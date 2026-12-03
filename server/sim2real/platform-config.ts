/**
 * Platform-wide operational configuration that admins edit from the workbench.
 *
 * Values live in a small JSON file beside the ledger and override the same
 * environment variables at read time, so a save takes effect without a
 * restart. Deployment bindings (ports, origins, secrets, HSTS, auth, storage
 * roots) stay on the server: they are listed read-only here because changing
 * them at runtime would split boot-time and request-time behaviour.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PLATFORM_CONFIG_SCHEMA_VERSION = 2;
export const PLATFORM_CONFIG_AUDIT_LIMIT = 50;
export const PLATFORM_CONFIG_POOL_LIMIT = 32;

export type PlatformConfigFieldKind =
  'integer' | 'boolean' | 'choice' | 'url' | 'host-list' | 'pool' | 'text' | 'secret';

export type PlatformConfigGroup =
  'quota' | 'compute' | 'simulation' | 'agent' | 'station' | 'audit';

/** How a consumer interprets the raw string; the stored form is always '1' / '0'. */
export type PlatformConfigBooleanStyle = 'truthy' | 'strict' | 'opt-out';

export type PlatformConfigUrlPolicy = 'any' | 'https' | 'tls-or-loopback';

export interface PlatformConfigField {
  key: string;
  label: string;
  description: string;
  group: PlatformConfigGroup;
  kind: PlatformConfigFieldKind;
  min?: number;
  max?: number;
  default: string;
  unit?: string;
  options?: ReadonlyArray<{ value: string; label: string }>;
  booleanStyle?: PlatformConfigBooleanStyle;
  urlPolicy?: PlatformConfigUrlPolicy;
  maxLength?: number;
  absolutePath?: boolean;
}

export interface PlatformConfigGroupView {
  id: PlatformConfigGroup;
  label: string;
  description: string;
}

export const PLATFORM_CONFIG_GROUPS: readonly PlatformConfigGroupView[] = [
  {
    id: 'quota',
    label: '并发与保留',
    description: '账号配额、Run 有效期与遥测保留策略。',
  },
  {
    id: 'compute',
    label: '执行资源端点',
    description: '共享 GPU、本地 Worker、RoboGo 与 BoardAgent 端点；令牌只写不读，留空保留当前值。',
  },
  {
    id: 'simulation',
    label: '仿真与媒体',
    description: 'MicroDuck / MuJoCo 上游地址、代理开关与回放视频工具。',
  },
  {
    id: 'agent',
    label: '智能体与超时',
    description: 'DSH 回合、Agent 执行器与 Studio 上游请求的超时。',
  },
  {
    id: 'station',
    label: '板端工位',
    description: '策略加载的真机演练要求；驱动 / 策略 / 机械臂总开关在「板端工位」视图热切换。',
  },
  {
    id: 'audit',
    label: '审计与台账',
    description: '审计日志轮转与台账写入租约。',
  },
];

const SHARED_GPU_DESCRIPTION =
  '保存后立即生效：出现在每个账号的「执行资源」里。地址须是平台可达的 worker /train 入口，令牌与 worker 端配置一致。';
const SECRET_DESCRIPTION = '仅写入，不回显；留空表示保留当前令牌。';
const TOKEN_HELP = '（至少 32 位可见字符）';

export const PLATFORM_CONFIG_FIELDS: readonly PlatformConfigField[] = [
  {
    key: 'RDK_SIM2REAL_MAX_ACTIVE_RUNS',
    label: '账号并发 Run 上限',
    description:
      '每个账号同时处于排队或运行中的 Run 数上限；超出时提交返回 SIM2REAL_ACTIVE_RUN_QUOTA_EXCEEDED。',
    group: 'quota',
    kind: 'integer',
    min: 1,
    max: 100,
    default: '4',
    unit: '个',
  },
  {
    key: 'RDK_SIM2REAL_ACTIVE_RUN_TTL_SECONDS',
    label: '活跃 Run 有效期',
    description: '一个 Run 在没有 Worker 确认前最多保留多久；超时后按丢失处理并释放并发名额。',
    group: 'quota',
    kind: 'integer',
    min: 5 * 60,
    max: 7 * 24 * 60 * 60,
    default: String(24 * 60 * 60),
    unit: '秒',
  },
  {
    key: 'RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS',
    label: 'Worker 失联判定窗口',
    description: '运行中的 Run 超过该时长没有任何进度或心跳，按 Worker 失联关闭并释放并发名额。',
    group: 'quota',
    kind: 'integer',
    min: 60,
    max: 7 * 24 * 60 * 60,
    default: String(60 * 60),
    unit: '秒',
  },
  {
    key: 'RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS',
    label: '算力健康检查有效期',
    description: 'Worker 健康检查结果的新鲜窗口；超过后提交前需要重新「检查连接」。',
    group: 'quota',
    kind: 'integer',
    min: 30,
    max: 24 * 60 * 60,
    default: String(10 * 60),
    unit: '秒',
  },
  {
    key: 'RDK_SIM2REAL_TELEMETRY_RETENTION_DAYS',
    label: '遥测保留天数',
    description: '0 表示不清理；大于 0 时按保留期裁剪遥测分片。',
    group: 'quota',
    kind: 'integer',
    min: 0,
    max: 3_650,
    default: '0',
    unit: '天',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_POOL_JSON',
    label: '课堂共享 GPU 池',
    description: SHARED_GPU_DESCRIPTION,
    group: 'compute',
    kind: 'pool',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_NAME',
    label: '单项共享 GPU 名称（旧版）',
    description: '兼容早期单项共享 GPU 配置；池不为空时仍会同时出现。',
    group: 'compute',
    kind: 'text',
    maxLength: 120,
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_URL',
    label: '单项共享 GPU 地址（旧版）',
    description: SHARED_GPU_DESCRIPTION,
    group: 'compute',
    kind: 'url',
    urlPolicy: 'any',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_TOKEN',
    label: '单项共享 GPU 令牌（旧版）',
    description: SECRET_DESCRIPTION,
    group: 'compute',
    kind: 'secret',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_LOCAL_RUNNER_URL',
    label: '本地训练 Worker 地址',
    description:
      '平台自建训练 Worker 的 /train 入口，推荐回环 SSH 隧道（如 http://127.0.0.1:19091/train）。留空表示未启用。',
    group: 'compute',
    kind: 'url',
    urlPolicy: 'any',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_LOCAL_RUNNER_TOKEN',
    label: '本地训练 Worker 令牌',
    description: `非回环地址或生产部署必填${TOKEN_HELP}。${SECRET_DESCRIPTION}`,
    group: 'compute',
    kind: 'secret',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_LOCAL_RUNNER_MODE',
    label: '本地 Worker 运行模式',
    description: '「仅模拟」用于无 CUDA 的演练环境：提交会走完整流程但不产生真实模型。',
    group: 'compute',
    kind: 'choice',
    default: '',
    options: [
      { value: '', label: '真实引擎（默认）' },
      { value: 'mock', label: '仅模拟' },
    ],
  },
  {
    key: 'RDK_SIM2REAL_ROBOGO_RUNNER_URL',
    label: 'RoboGo Runner 地址',
    description: 'RoboGo 训练 Runner 的 HTTPS /train 入口；留空表示未启用。',
    group: 'compute',
    kind: 'url',
    urlPolicy: 'https',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_ROBOGO_TOKEN',
    label: 'RoboGo 全局令牌',
    description: `仅在单用户私有部署生效；多用户部署按请求头转发。${TOKEN_HELP}。${SECRET_DESCRIPTION}`,
    group: 'compute',
    kind: 'secret',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_ROBOGO_API_URL',
    label: 'RoboGo API 地址',
    description: 'RoboGo 账号 / 任务 API 的根地址；留空表示未启用。',
    group: 'compute',
    kind: 'url',
    urlPolicy: 'any',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_BOARD_AGENT_URL',
    label: 'BoardAgent 直连地址',
    description:
      '板端 BoardAgent 的直连端点；远程必须 HTTPS，回环可用 HTTP。留空时只能经 Studio 本地桥接。',
    group: 'compute',
    kind: 'url',
    urlPolicy: 'tls-or-loopback',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_BOARD_AGENT_TOKEN',
    label: 'BoardAgent 令牌',
    description: `配置了直连地址的生产部署必填${TOKEN_HELP}。${SECRET_DESCRIPTION}`,
    group: 'compute',
    kind: 'secret',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS',
    label: '私网 HTTPS Worker 允许名单',
    description: '允许直连的私网 / 回环 HTTPS Worker 主机名或 IP，逗号分隔，不支持通配符。',
    group: 'compute',
    kind: 'host-list',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_MICRODUCK_URL',
    label: 'MicroDuck 上游地址',
    description:
      '外部托管的 MicroDuck 仿真入口；须为 https 或回环 http。留空时使用服务器本地挂载的静态资源。',
    group: 'simulation',
    kind: 'url',
    urlPolicy: 'tls-or-loopback',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_MICRODUCK_PROXY',
    label: 'MicroDuck 同源代理',
    description:
      '开启后由平台同源代理 MicroDuck，Agent 才能发送白名单动作；关闭后页面直接跳转上游地址。',
    group: 'simulation',
    kind: 'boolean',
    booleanStyle: 'opt-out',
    default: '1',
  },
  {
    key: 'RDK_SIM2REAL_REQUIRE_MICRODUCK',
    label: '健康检查要求 MicroDuck 可达',
    description: '开启后 MicroDuck 上游不可达时健康检查报告未就绪。',
    group: 'simulation',
    kind: 'boolean',
    booleanStyle: 'truthy',
    default: '0',
  },
  {
    key: 'RDK_SIM2REAL_MUJOCO_WEB_URL',
    label: 'MuJoCo 网页仿真地址',
    description: '本地 MuJoCo 网页仿真服务的根地址，用于同源桥接；留空表示未启用。',
    group: 'simulation',
    kind: 'url',
    urlPolicy: 'any',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_FFMPEG_PATH',
    label: 'ffmpeg 路径',
    description: '回放视频导出使用的 ffmpeg 可执行文件绝对路径；留空时从 PATH 查找。',
    group: 'simulation',
    kind: 'text',
    absolutePath: true,
    maxLength: 512,
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_DSH_TURN_TIMEOUT_MS',
    label: '智能体单轮对话超时',
    description: 'DSH 单轮对话的最长时长；超过后返回稳定的 JSON 错误而不是断开连接。',
    group: 'agent',
    kind: 'integer',
    min: 1_000,
    max: 119_000,
    default: '110000',
    unit: '毫秒',
  },
  {
    key: 'RDK_SIM2REAL_AGENT_EXECUTOR_TIMEOUT_MS',
    label: 'Agent 命令执行超时',
    description: 'rdk_* 工具单次命令执行的最长时长。',
    group: 'agent',
    kind: 'integer',
    min: 1_000,
    max: 60_000,
    default: '15000',
    unit: '毫秒',
  },
  {
    key: 'RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS',
    label: 'Studio 上游请求超时',
    description: '平台转发到 Studio 本地桥接 / 设备命令的单次请求最长时长。',
    group: 'agent',
    kind: 'integer',
    min: 100,
    max: 30_000,
    default: '15000',
    unit: '毫秒',
  },
  {
    key: 'RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL',
    label: '策略加载要求真机演练回执',
    description:
      '开启后 policy/load 必须携带与板端文件摘要一致的演练回执，否则拒绝加载；关闭时演练证据仅作提示。',
    group: 'station',
    kind: 'boolean',
    booleanStyle: 'strict',
    default: '0',
  },
  {
    key: 'RDK_SIM2REAL_AUDIT_MAX_BYTES',
    label: '审计日志分片上限',
    description: '单个审计日志文件的上限，超过后轮转为 .1 分片。',
    group: 'audit',
    kind: 'integer',
    min: 1024 * 1024,
    max: 512 * 1024 * 1024,
    default: String(64 * 1024 * 1024),
    unit: '字节',
  },
  {
    key: 'RDK_SIM2REAL_STORAGE_LEASE_STALE_SECONDS',
    label: '台账写入租约过期秒数',
    description: '写入租约心跳超过该时长未更新时，另一实例可以接管写入。',
    group: 'audit',
    kind: 'integer',
    min: 10,
    max: 24 * 60 * 60,
    default: '300',
    unit: '秒',
  },
];

export interface PlatformConfigReadOnlyField {
  key: string;
  label: string;
  category: string;
  secret?: boolean;
  note?: string;
}

const BIND = '端口、来源与部署形态';
const AUTH = '登录与信任边界';
const SECURITY = '安全头与签名密钥';
const STORAGE = '存储与路径';
const RUNTIME = '运行时绑定';

export const PLATFORM_CONFIG_READONLY_FIELDS: readonly PlatformConfigReadOnlyField[] = [
  { key: 'RDK_SIM2REAL_PUBLIC_BASE_PATH', label: '公开路径前缀', category: BIND },
  { key: 'RDK_SIM2REAL_PUBLIC_ORIGIN', label: '公开来源', category: BIND },
  { key: 'RDK_SIM2REAL_ALLOWED_ORIGINS', label: '允许的页面来源', category: BIND },
  { key: 'RDK_SIM2REAL_STUDIO_ORIGIN', label: 'Studio 页面来源', category: BIND },
  { key: 'RDK_SIM2REAL_STUDIO_EXEC_ORIGIN', label: 'Studio 执行来源', category: BIND },
  { key: 'RDK_SIM2REAL_STUDIO_DESKTOP_ORIGIN', label: 'Studio 桌面端来源', category: BIND },
  { key: 'RDK_SIM2REAL_STUDIO_SHELL_URL', label: 'Studio Shell 地址', category: BIND },
  { key: 'RDK_SIM2REAL_STUDIO_DEVICE_ID', label: 'Studio 设备标识', category: BIND },
  { key: 'RDK_SIM2REAL_STUDIO_AGENT_PORT', label: 'Studio 本地 Agent 端口', category: BIND },
  { key: 'RDK_SIM2REAL_DEPLOYMENT', label: '部署形态', category: BIND },
  { key: 'RDK_SIM2REAL_BIND_HOST', label: '监听地址', category: BIND },
  { key: 'RDK_SIM2REAL_HOST', label: '本地桥接判定地址', category: BIND },
  { key: 'RDK_SIM2REAL_PORT', label: '监听端口', category: BIND },
  { key: 'RDK_SIM2REAL_RATE_LIMIT_PER_MINUTE', label: '每分钟请求限流', category: BIND },
  { key: 'RDK_SIM2REAL_LOG_LEVEL', label: '日志级别', category: BIND },

  { key: 'RDK_SIM2REAL_AUTH_MODE', label: '登录模式', category: AUTH },
  { key: 'RDK_SIM2REAL_SSO_ENABLED', label: '启用 SSO', category: AUTH },
  { key: 'RDK_SIM2REAL_SSO_REQUIRED', label: '强制登录', category: AUTH },
  { key: 'RDK_SIM2REAL_TRUSTED_PROXY_SECRET', label: '可信代理密钥', category: AUTH, secret: true },
  {
    key: 'RDK_SIM2REAL_TRUSTED_PROXY_MAX_AGE_SECONDS',
    label: '可信代理头有效期',
    category: AUTH,
  },
  { key: 'RDK_SIM2REAL_UC_SSO_BASE', label: '用户中心 SSO 地址', category: AUTH },
  { key: 'RDK_SIM2REAL_UC_CLIENT_ID', label: '用户中心客户端 ID', category: AUTH },
  {
    key: 'RDK_SIM2REAL_UC_CLIENT_SECRET',
    label: '用户中心客户端密钥',
    category: AUTH,
    secret: true,
  },
  {
    key: 'RDK_SIM2REAL_UC_SESSION_SECRET',
    label: '用户中心会话密钥',
    category: AUTH,
    secret: true,
  },
  { key: 'RDK_SIM2REAL_UC_SESSION_TTL_MS', label: '用户中心会话时长', category: AUTH },
  { key: 'RDK_SIM2REAL_UC_JWKS_URL', label: '用户中心 JWKS 地址', category: AUTH },
  { key: 'RDK_SIM2REAL_UC_JWT_ISSUER', label: '用户中心 JWT 签发者', category: AUTH },
  { key: 'RDK_SIM2REAL_UC_CALLBACK_PATH', label: '用户中心回调路径', category: AUTH },
  {
    key: 'RDK_SIM2REAL_UC_DIRECT_AES_KEY',
    label: '用户中心直连 AES 密钥',
    category: AUTH,
    secret: true,
  },

  { key: 'RDK_SIM2REAL_ENABLE_HSTS', label: 'HSTS', category: SECURITY },
  { key: 'RDK_SIM2REAL_HSTS_INCLUDE_SUBDOMAINS', label: 'HSTS 含子域', category: SECURITY },
  { key: 'RDK_SIM2REAL_CSP_DISABLE', label: '关闭内容安全策略', category: SECURITY },
  { key: 'RDK_SIM2REAL_CSP_EXTRA_FRAME_SRC', label: 'CSP 额外 frame-src', category: SECURITY },
  { key: 'RDK_SIM2REAL_CSP_EXTRA_CONNECT_SRC', label: 'CSP 额外 connect-src', category: SECURITY },
  {
    key: 'RDK_SIM2REAL_TELEMETRY_ATTESTATION_SECRET',
    label: '遥测签名密钥',
    category: SECURITY,
    secret: true,
  },
  {
    key: 'RDK_SIM2REAL_TELEMETRY_TOKEN_SECRET',
    label: '遥测令牌密钥（旧版）',
    category: SECURITY,
    secret: true,
  },
  {
    key: 'RDK_SIM2REAL_TELEMETRY_HMAC_SECRET',
    label: '遥测 HMAC 密钥（旧版）',
    category: SECURITY,
    secret: true,
  },

  { key: 'RDK_SIM2REAL_STORAGE_DIR', label: '数据目录', category: STORAGE },
  { key: 'RDK_SIM2REAL_STORAGE_READ_ONLY', label: '台账只读模式', category: STORAGE },
  { key: 'RDK_SIM2REAL_STORAGE_LEASE', label: '台账写入租约', category: STORAGE },
  { key: 'RDK_SIM2REAL_AUDIT_FILE', label: '审计日志路径', category: STORAGE },
  { key: 'RDK_SIM2REAL_MICRODUCK_ROOT', label: 'MicroDuck 静态资源目录', category: STORAGE },
  {
    key: 'RDK_SIM2REAL_PLATFORM_CONFIG_FILE',
    label: '平台配置文件路径',
    category: STORAGE,
    note: '引导项：后台配置的持久化位置本身只能由服务器决定。',
  },
  {
    key: 'RDK_SIM2REAL_ADMIN_ACCOUNTS',
    label: '管理员账号名单',
    category: STORAGE,
    note: '引导项：管理员名单只能由服务器环境变量授予。',
  },

  { key: 'RDK_SIM2REAL_DSH_RUNTIME', label: '启用 DSH 智能体运行时', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DSH_HOME', label: 'DSH 会话目录', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DSH_MODEL', label: '智能体模型', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DSH_BASE_URL', label: '智能体网关地址', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DSH_API_KEY', label: '智能体网关密钥', category: RUNTIME, secret: true },
  { key: 'RDK_SIM2REAL_DSH_VISION_MODELS', label: '智能体视觉模型', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DOBS_URL', label: '运维上报地址', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DOBS_TOKEN_FILE', label: '运维上报令牌文件', category: RUNTIME },
  { key: 'RDK_SIM2REAL_DOBS_REPORT_ENABLED', label: '运维上报开关', category: RUNTIME },
  {
    key: 'RDK_SIM2REAL_STATION_DRIVE_ENABLED',
    label: '受限驱动总开关（环境默认值）',
    category: RUNTIME,
    note: '可在「板端工位」视图运行时切换，无需重启。',
  },
  {
    key: 'RDK_SIM2REAL_STATION_POLICY_ENABLED',
    label: '策略运动总开关（环境默认值）',
    category: RUNTIME,
    note: '可在「板端工位」视图运行时切换，无需重启。',
  },
  {
    key: 'RDK_SIM2REAL_STATION_ARM_ENABLED',
    label: '机械臂总开关（环境默认值）',
    category: RUNTIME,
    note: '可在「板端工位」视图运行时切换，无需重启。',
  },
  {
    key: 'RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED',
    label: 'OriginMan 实时遥操总开关（环境默认值）',
    category: RUNTIME,
    note: '可在 OriginMan 3D 实时仿真工作台运行时切换，需配合板端开关双闸放行。',
  },
];

export interface PlatformConfigPoolEntry {
  name: string;
  runnerUrl: string;
  runnerToken?: string;
}

export interface PlatformConfigPoolView {
  name: string;
  runnerUrl: string;
  tokenConfigured: boolean;
}

export interface PlatformConfigAuditChange {
  key: string;
  before: string;
  after: string;
}

export interface PlatformConfigAuditEntry {
  at: string;
  by: string;
  changes: PlatformConfigAuditChange[];
}

interface StoredPlatformConfig {
  schemaVersion: number;
  updatedAt?: string;
  updatedBy?: string;
  values?: Record<string, string>;
  audit?: PlatformConfigAuditEntry[];
}

export interface PlatformConfigFieldView extends PlatformConfigField {
  value: string;
  source: 'override' | 'env' | 'default';
  configured: boolean;
}

export interface PlatformConfigResponse {
  ok: true;
  schemaVersion: number;
  storage: { path: string } | { error: string };
  groups: ReadonlyArray<PlatformConfigGroupView>;
  fields: PlatformConfigFieldView[];
  pool: PlatformConfigPoolView[];
  legacySharedGpu: { name: string; url: string; tokenConfigured: boolean };
  readOnly: Array<{
    key: string;
    label: string;
    category: string;
    note?: string;
    value: string;
    configured: boolean;
    secret: boolean;
  }>;
  audit: PlatformConfigAuditEntry[];
}

export interface PlatformConfigUpdateFailure {
  ok: false;
  message: string;
  details: Array<{ key: string; message: string }>;
}

export type PlatformConfigUpdateResult =
  { ok: true; response: PlatformConfigResponse; changed: boolean } | PlatformConfigUpdateFailure;

export type PlatformConfigValuesInput = Record<string, unknown>;

const EMPTY_RESPONSE_STORAGE = { error: '未配置 RDK_SIM2REAL_STORAGE_DIR，无法持久化平台配置。' };
const TRUTHY_FLAGS = new Set(['1', 'true', 'yes', 'on']);
const FALSY_FLAGS = new Set(['0', 'false', 'no', 'off', '']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const HOST_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const IPV6_LITERAL = /^[a-f0-9:]{2,45}$/;

function configuredStorageRoot(): string {
  return String(process.env.RDK_SIM2REAL_STORAGE_DIR ?? '').trim();
}

export function platformConfigFilePath(): string | null {
  const explicit = String(process.env.RDK_SIM2REAL_PLATFORM_CONFIG_FILE ?? '').trim();
  if (explicit) return explicit;
  const root = configuredStorageRoot();
  return root ? path.join(root, 'platform-config.json') : null;
}

/** Admin accounts are the SSO account ids listed in RDK_SIM2REAL_ADMIN_ACCOUNTS (comma separated). */
export function platformAdminAccounts(): string[] {
  return String(process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => /^[^\u0000-\u001f\u007f]{1,160}$/.test(value) && !value.includes('/'));
}

export function isPlatformAdmin(accountId: string | undefined | null): boolean {
  const id = String(accountId ?? '').trim();
  return id.length > 0 && platformAdminAccounts().includes(id);
}

let cache: { file: string; mtimeMs: number; size: number; config: StoredPlatformConfig } | null =
  null;

function emptyConfig(): StoredPlatformConfig {
  return { schemaVersion: PLATFORM_CONFIG_SCHEMA_VERSION, values: {}, audit: [] };
}

function readStoredConfig(): { config: StoredPlatformConfig; file: string | null; error?: string } {
  const file = platformConfigFilePath();
  if (!file) return { config: emptyConfig(), file, error: EMPTY_RESPONSE_STORAGE.error };
  try {
    const stat = fs.statSync(file);
    if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size)
      return { config: cache.config, file };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredPlatformConfig;
    const config: StoredPlatformConfig = {
      schemaVersion: Number.isInteger(parsed?.schemaVersion)
        ? parsed.schemaVersion
        : PLATFORM_CONFIG_SCHEMA_VERSION,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : undefined,
      updatedBy: typeof parsed?.updatedBy === 'string' ? parsed.updatedBy : undefined,
      values:
        parsed?.values && typeof parsed.values === 'object' && !Array.isArray(parsed.values)
          ? Object.fromEntries(
              Object.entries(parsed.values).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : {},
      audit: Array.isArray(parsed?.audit)
        ? parsed.audit.filter(
            (entry) =>
              entry &&
              typeof entry.at === 'string' &&
              typeof entry.by === 'string' &&
              Array.isArray(entry.changes),
          )
        : [],
    };
    cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, config };
    return { config, file };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const config = emptyConfig();
      cache = { file, mtimeMs: -1, size: -1, config };
      return { config, file };
    }
    return {
      config: emptyConfig(),
      file,
      error: `平台配置文件不可读：${(error as Error).message}`,
    };
  }
}

/**
 * Resolve a setting the way the server actually uses it. A key present in the
 * admin file wins even when empty (an empty pool really means "no pool");
 * otherwise the environment applies and callers fall back to their defaults.
 */
export function platformSetting(key: string): string | undefined {
  const { config } = readStoredConfig();
  if (config.values && Object.prototype.hasOwnProperty.call(config.values, key))
    return config.values[key];
  const env = process.env[key];
  return typeof env === 'string' && env.trim() ? env : undefined;
}

function isSecretKey(key: string): boolean {
  return PLATFORM_CONFIG_FIELDS.some((field) => field.key === key && field.kind === 'secret');
}

function envValue(key: string): string | undefined {
  const env = process.env[key];
  return typeof env === 'string' && env.trim() ? env : undefined;
}

/** Apply the consumer's own truthiness rule to a raw value; unset falls back to the field default. */
function booleanEnabled(field: PlatformConfigField, raw: string | undefined): boolean {
  const text = String(raw ?? field.default)
    .trim()
    .toLowerCase();
  if (field.booleanStyle === 'strict') return text === '1';
  if (field.booleanStyle === 'opt-out') return !FALSY_FLAGS.has(text);
  return TRUTHY_FLAGS.has(text);
}

function parsePool(raw: string | undefined): PlatformConfigPoolEntry[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
      )
      .slice(0, PLATFORM_CONFIG_POOL_LIMIT)
      .map((entry) => ({
        name: String(entry.name ?? ''),
        runnerUrl: String(entry.runnerUrl ?? ''),
        runnerToken: typeof entry.runnerToken === 'string' ? entry.runnerToken : '',
      }));
  } catch {
    return [];
  }
}

function normalizePoolEntry(entry: unknown): PlatformConfigPoolEntry {
  const record =
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : {};
  return {
    name: String(record.name ?? '').trim(),
    runnerUrl: String(record.runnerUrl ?? '').trim(),
    runnerToken: String(record.runnerToken ?? '').trim(),
  };
}

export function isValidRunnerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function isValidRunnerToken(value: string): boolean {
  return /^[\x21-\x7e]{32,4096}$/.test(value);
}

function normalizeUrl(value: string, policy: PlatformConfigUrlPolicy): string | null {
  if (!isValidRunnerUrl(value)) return null;
  const url = new URL(value);
  if (policy === 'https' && url.protocol !== 'https:') return null;
  if (
    policy === 'tls-or-loopback' &&
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.replace(/^\[|\]$/g, '')))
  )
    return null;
  return url.toString().replace(/\/+$/, '');
}

function urlPolicyMessage(policy: PlatformConfigUrlPolicy): string {
  if (policy === 'https') return '须为不含凭据、查询和片段的 https URL。';
  if (policy === 'tls-or-loopback')
    return '须为不含凭据、查询和片段的 https URL（回环地址可用 http）。';
  return '须为不含凭据、查询和片段的 http(s) URL。';
}

function normalizeHostList(value: string): string | null {
  const hosts: string[] = [];
  for (const item of value.split(',')) {
    const host = item
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    if (!host) continue;
    if (!(HOST_NAME.test(host) || IPV6_LITERAL.test(host))) return null;
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts.join(',');
}

function validText(field: PlatformConfigField, value: string): boolean {
  if (value.length > (field.maxLength ?? 120)) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (field.absolutePath && value && !path.isAbsolute(value)) return false;
  return true;
}

function validName(value: string): boolean {
  return value.length >= 1 && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value);
}

function currentPoolTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const entry of parsePool(platformSetting('RDK_SIM2REAL_SHARED_GPU_POOL_JSON'))) {
    const url = entry.runnerUrl.trim();
    if (url && entry.runnerToken && !tokens.has(url)) tokens.set(url, entry.runnerToken);
  }
  return tokens;
}

function describePool(pool: PlatformConfigPoolEntry[]): string {
  return JSON.stringify(
    pool.map((entry) => ({
      name: entry.name,
      runnerUrl: entry.runnerUrl,
      runnerToken: entry.runnerToken,
    })),
  );
}

function tokenFingerprint(value: string): string {
  return 'token:' + createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** Audit-safe description: secrets and pool tokens appear only as one-way fingerprints. */
function describeValue(key: string, value: string | undefined): string {
  if (isSecretKey(key)) return value ? tokenFingerprint(value) : 'empty';
  if (key === 'RDK_SIM2REAL_SHARED_GPU_POOL_JSON') {
    const pool = parsePool(value);
    return (
      pool
        .map(
          (entry) =>
            `${entry.name}@${entry.runnerUrl}#${entry.runnerToken ? tokenFingerprint(entry.runnerToken) : 'no-token'}`,
        )
        .join(', ') || 'empty'
    );
  }
  return value ? value : 'empty';
}

function fieldSource(key: string): PlatformConfigFieldView['source'] {
  if (Object.prototype.hasOwnProperty.call(readStoredConfig().config.values ?? {}, key))
    return 'override';
  return envValue(key) ? 'env' : 'default';
}

/** What the form shows: the raw value when one is set, otherwise the consumer's default. */
function fieldValue(field: PlatformConfigField): string {
  const raw = platformSetting(field.key);
  if (field.kind === 'secret') return '';
  if (field.kind === 'pool') return '[]';
  if (field.kind === 'boolean') return booleanEnabled(field, raw) ? '1' : '0';
  if (field.kind === 'choice')
    return field.options?.some((option) => option.value === raw) ? (raw as string) : field.default;
  return raw ?? field.default;
}

export function readPlatformConfig(): PlatformConfigResponse {
  const { config, file, error } = readStoredConfig();
  const pool = parsePool(platformSetting('RDK_SIM2REAL_SHARED_GPU_POOL_JSON') ?? '').map(
    (entry) => ({
      name: entry.name,
      runnerUrl: entry.runnerUrl,
      tokenConfigured: Boolean(entry.runnerToken),
    }),
  );
  const fields: PlatformConfigFieldView[] = PLATFORM_CONFIG_FIELDS.map((field) => ({
    ...field,
    value: fieldValue(field),
    source: fieldSource(field.key),
    configured: Boolean(platformSetting(field.key)),
  }));
  const readOnly = PLATFORM_CONFIG_READONLY_FIELDS.map((field) => {
    const value = String(process.env[field.key] ?? '').trim();
    return {
      key: field.key,
      label: field.label,
      category: field.category,
      ...(field.note ? { note: field.note } : {}),
      value: field.secret ? '' : value,
      configured: Boolean(value),
      secret: Boolean(field.secret),
    };
  });
  return {
    ok: true,
    schemaVersion: PLATFORM_CONFIG_SCHEMA_VERSION,
    storage: error ? { error } : { path: file as string },
    groups: PLATFORM_CONFIG_GROUPS,
    fields,
    pool,
    legacySharedGpu: {
      name: platformSetting('RDK_SIM2REAL_SHARED_GPU_NAME') ?? '',
      url: platformSetting('RDK_SIM2REAL_SHARED_GPU_URL') ?? '',
      tokenConfigured: Boolean(platformSetting('RDK_SIM2REAL_SHARED_GPU_TOKEN')),
    },
    readOnly,
    audit: (config.audit ?? []).slice(-20).reverse(),
  };
}

function fail(
  message: string,
  details: PlatformConfigUpdateFailure['details'] = [],
): PlatformConfigUpdateFailure {
  return { ok: false, message, details };
}

/**
 * Validate a partial update and persist it. `null` for a key drops its
 * override so the environment or default applies again. Secrets are
 * write-only: an empty value keeps the token already configured for the same
 * runner URL, so the UI never needs the plaintext to round-trip.
 */
export function updatePlatformConfig(
  input: PlatformConfigValuesInput | undefined,
  actor: string,
): PlatformConfigUpdateResult {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return fail('请求体必须是 { values: { … } }。');
  const { config, file, error } = readStoredConfig();
  if (error) return fail(error);
  const currentValues = config.values ?? {};
  const next = { ...currentValues };
  const details: PlatformConfigUpdateFailure['details'] = [];
  const allowed = new Set(PLATFORM_CONFIG_FIELDS.map((field) => field.key));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) details.push({ key, message: '不是可编辑的平台配置项。' });
  }

  const tokens = currentPoolTokens();
  for (const field of PLATFORM_CONFIG_FIELDS) {
    if (!(field.key in input)) continue;
    const raw = input[field.key];
    if (raw === null) {
      delete next[field.key];
      continue;
    }
    if (field.kind === 'integer') {
      const text =
        typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
      if (
        !/^\d{1,10}$/.test(text) ||
        Number(text) < (field.min ?? 0) ||
        Number(text) > (field.max ?? 0)
      ) {
        details.push({
          key: field.key,
          message: `${field.label}须为 ${field.min}–${field.max} 的整数。`,
        });
        continue;
      }
      next[field.key] = String(Number(text));
    } else if (field.kind === 'boolean') {
      const text =
        typeof raw === 'boolean'
          ? String(raw)
          : typeof raw === 'string'
            ? raw.trim().toLowerCase()
            : '';
      if (!TRUTHY_FLAGS.has(text) && !FALSY_FLAGS.has(text)) {
        details.push({ key: field.key, message: `${field.label}须为布尔值。` });
        continue;
      }
      // Canonical form first: a strict consumer ('1' only) must still see an enabled switch.
      next[field.key] = TRUTHY_FLAGS.has(text) ? '1' : '0';
    } else if (field.kind === 'choice') {
      const text = typeof raw === 'string' ? raw : '';
      if (!field.options?.some((option) => option.value === text)) {
        details.push({ key: field.key, message: `${field.label}不在可选范围内。` });
        continue;
      }
      next[field.key] = text;
    } else if (field.kind === 'url') {
      const text = typeof raw === 'string' ? raw.trim() : '';
      const normalized = text ? normalizeUrl(text, field.urlPolicy ?? 'any') : '';
      if (normalized === null) {
        details.push({
          key: field.key,
          message: `${field.label}${urlPolicyMessage(field.urlPolicy ?? 'any')}`,
        });
        continue;
      }
      next[field.key] = normalized;
    } else if (field.kind === 'host-list') {
      const normalized = normalizeHostList(typeof raw === 'string' ? raw : '');
      if (normalized === null) {
        details.push({
          key: field.key,
          message: `${field.label}须为逗号分隔的主机名或 IP，不支持通配符。`,
        });
        continue;
      }
      next[field.key] = normalized;
    } else if (field.kind === 'pool') {
      if (!Array.isArray(raw)) {
        details.push({ key: field.key, message: '共享 GPU 池必须是数组。' });
        continue;
      }
      if (raw.length > PLATFORM_CONFIG_POOL_LIMIT) {
        details.push({
          key: field.key,
          message: `共享 GPU 池最多 ${PLATFORM_CONFIG_POOL_LIMIT} 项。`,
        });
        continue;
      }
      const pool: PlatformConfigPoolEntry[] = [];
      const seen = new Set<string>();
      raw.forEach((item, index) => {
        const entry = normalizePoolEntry(item);
        if (!validName(entry.name)) {
          details.push({
            key: field.key,
            message: `第 ${index + 1} 项名称须为 1–120 个可见字符。`,
          });
          return;
        }
        if (!isValidRunnerUrl(entry.runnerUrl)) {
          details.push({
            key: field.key,
            message: `第 ${index + 1} 项地址须为不含凭据、查询和片段的 http(s) URL。`,
          });
          return;
        }
        if (seen.has(entry.runnerUrl)) {
          details.push({ key: field.key, message: `第 ${index + 1} 项地址重复。` });
          return;
        }
        seen.add(entry.runnerUrl);
        const token = entry.runnerToken || tokens.get(entry.runnerUrl) || '';
        if (!isValidRunnerToken(token)) {
          details.push({
            key: field.key,
            message: `第 ${index + 1} 项令牌缺失或格式无效（32 位以上可见字符）。`,
          });
          return;
        }
        pool.push({ name: entry.name, runnerUrl: entry.runnerUrl, runnerToken: token });
      });
      if (details.length) continue;
      next[field.key] = describePool(pool);
    } else if (field.kind === 'secret') {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (text) {
        if (!isValidRunnerToken(text)) {
          details.push({
            key: field.key,
            message: `${field.label}格式无效（32 位以上可见字符）。`,
          });
          continue;
        }
        next[field.key] = text;
      }
      // Empty keeps the current token; it is never cleared from the UI.
    } else {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!validText(field, text)) {
        details.push({
          key: field.key,
          message: field.absolutePath
            ? `${field.label}须为绝对路径，且不超过 ${field.maxLength ?? 120} 个可见字符。`
            : `${field.label}须为 0–${field.maxLength ?? 120} 个可见字符。`,
        });
        continue;
      }
      next[field.key] = text;
    }
  }
  if (details.length) return fail('部分配置项无效，未保存。', details);

  const legacyToken =
    next.RDK_SIM2REAL_SHARED_GPU_TOKEN ?? platformSetting('RDK_SIM2REAL_SHARED_GPU_TOKEN') ?? '';
  const legacyUrl =
    next.RDK_SIM2REAL_SHARED_GPU_URL ?? platformSetting('RDK_SIM2REAL_SHARED_GPU_URL') ?? '';
  if (legacyUrl && !legacyToken)
    return fail('单项共享 GPU 地址已填写，但没有可用令牌。', [
      { key: 'RDK_SIM2REAL_SHARED_GPU_TOKEN', message: '请填写令牌。' },
    ]);

  const changes: PlatformConfigAuditChange[] = [];
  const current = config.values ?? {};
  for (const field of PLATFORM_CONFIG_FIELDS) {
    const beforeStored = Object.prototype.hasOwnProperty.call(current, field.key)
      ? current[field.key]
      : undefined;
    const afterStored = Object.prototype.hasOwnProperty.call(next, field.key)
      ? next[field.key]
      : undefined;
    if (beforeStored === afterStored) continue;
    // An explicit empty override is final; only a dropped override falls back to the environment.
    const dropped = !Object.prototype.hasOwnProperty.call(next, field.key);
    const effectiveAfter = dropped ? envValue(field.key) : afterStored;
    const effectiveBefore = platformSetting(field.key);
    changes.push({
      key: field.key,
      before: effectiveBefore === undefined ? '默认值' : describeValue(field.key, effectiveBefore),
      after:
        dropped && effectiveAfter === undefined
          ? '默认值'
          : describeValue(field.key, effectiveAfter),
    });
  }
  if (!changes.length) return { ok: true, response: readPlatformConfig(), changed: false };

  const now = new Date().toISOString();
  const updated: StoredPlatformConfig = {
    schemaVersion: PLATFORM_CONFIG_SCHEMA_VERSION,
    updatedAt: now,
    updatedBy: actor,
    values: next,
    audit: [...(config.audit ?? []), { at: now, by: actor, changes }].slice(
      -PLATFORM_CONFIG_AUDIT_LIMIT,
    ),
  };
  try {
    const target = file as string;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temporary, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (cause) {
    return fail(`平台配置写入失败：${(cause as Error).message}`);
  }
  cache = null;
  return { ok: true, response: readPlatformConfig(), changed: true };
}
