#!/usr/bin/env node

/**
 * Import a MuJoCo model as a complete robot pack (`npm run import:robot`).
 *
 * Onboarding a robot used to mean hand-writing three JSON files and copying a
 * model by hand. This tool takes a MuJoCo model (a `scene.xml`, or a model
 * directory such as a MuJoCo Menagerie robot folder) and writes what the
 * platform needs to list, replay and train the robot, with no hand-edited JSON:
 *
 *   robots/<id>/pack.json               robot pack: the catalog entry (template level)
 *   robots/<id>/models/<model-name>/…   the model and every asset it needs
 *   adapters/<id>.json                  training-only contract (`external-gpu`)
 *   tasks/<task-id>.json                pose-hold task for `generic-mjcf-ppo`
 *
 * Nothing is written before the engine accepts the model, and nothing stays
 * behind when the result fails the real validators:
 *
 *   1. ids are lowercase slugs and collide with nothing already declared;
 *   2. `engines/generic-mjcf-ppo/runner.py --describe` must accept the model.
 *      The policy dimensions come from that output, never from a guess;
 *   3. the model tree is copied and must work on its own: the engine's
 *      describe runs again on the copy;
 *   4. the three JSON files are written and re-read through the shared
 *      contract, the task resolver and the discovery catalog, then through the
 *      repository gates themselves. Any failure removes everything this run
 *      created.
 *
 * What the imported robot is: template level, training only. The platform
 * trains it to hold its default pose with `generic-mjcf-ppo` and replays it in
 * the 3D viewer; it never drives it (no board runtime, artifacts never
 * deployable). See docs/robot-onboarding.md.
 *
 * Usage (run through tsx so the TypeScript validators can be imported):
 *   npm run import:robot -- --id unitree-a1 --form legged \
 *     --model /path/to/mujoco_menagerie/unitree_a1 [--packs-dir <root>] [--json]
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveTaskPack } from './resolve-task-pack.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = '[import-robot]';
const ENGINE_ID = 'generic-mjcf-ppo';
const ENGINE_RUNNER = path.join(repositoryRoot, 'engines', ENGINE_ID, 'runner.py');
const TASK_KIND = 'mjcf-pose-hold';
const FORMS = ['wheeled', 'legged', 'arm', 'humanoid', 'other'];
/** Same rule as the robot pack contract (`shared/robot-pack.ts`). */
const SLUG = /^[a-z][a-z0-9-]{1,63}$/;
const SAFE_MODEL_NAME = /^[A-Za-z0-9][\w.+-]*$/;
/** The task resolver maps these short ids to built-in MicroDuck packs. */
const RESERVED_TASK_IDS = new Set(['walk', 'kick', 'recover', 'sit']);
/** The control rate of every platform joint contract, and the engine's default. */
const DECISION_HZ = 50;
/** Upper bound of `policy.observationSize` / `policy.actionSize` in the contract. */
const CONTRACT_DIMENSION_LIMIT = 4096;
const ATTRIBUTION_NAME = /^(?:licen[cs]e(?:[._-].*)?|notice|readme\.md|changelog\.md)$/i;
/** Standalone default of `npm run dev:sim2real`; another deployment prints its own origin. */
const STANDALONE_ORIGIN = 'http://127.0.0.1:18102';
const CHILD_TIMEOUT_MS = 10 * 60 * 1000;
const SKIP_REASONS = {
  'macos-metadata': '.DS_Store',
  appledouble: 'AppleDouble 文件',
  hidden: '隐藏文件',
  'python-cache': '__pycache__',
  mjx: 'MJX 文件',
  symlink: '符号链接',
  'not-a-regular-file': '非常规文件',
  'unnamed-png': '未被模型引用的 PNG（截图）',
  'unnamed-top-level-file': '顶层未被引用的文件',
};

const USAGE = `用法：npm run import:robot -- --id <slug> --form <wheeled|legged|arm|humanoid|other> --model <scene.xml | 目录> [选项]

选项：
  --id <slug>            机型 id（必填，小写短横线 slug）；契约 id 与之相同
  --display-name <text>  展示名；缺省时由模型目录名推导
  --form <form>          形态（必填）：wheeled | legged | arm | humanoid | other
  --model <path>         MuJoCo 模型（必填）：scene.xml 或模型目录（取其 scene.xml，
                         否则取顶层唯一的 *.xml）
  --task-id <slug>       任务包 id，默认 <id>-pose-hold
  --python <path>        运行引擎的 Python 解释器，默认 python3
  --packs-dir <root>     包根目录，默认仓库根目录；第三方机型放在仓库外的根目录
  --json                 以 JSON 输出机器可读摘要（诊断信息走 stderr）
  --help, -h             显示本帮助

产物（相对包根目录）：adapters/<id>.json、tasks/<task-id>.json、
robots/<id>/pack.json 与 robots/<id>/models/<模型目录名>/。`;

class ImportRefusal extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = 'ImportRefusal';
    this.code = code;
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// Arguments and output
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    id: '',
    displayName: '',
    form: '',
    model: '',
    taskId: '',
    python: 'python3',
    packsDir: repositoryRoot,
    json: false,
    help: false,
  };
  const valueFlags = new Map([
    ['--id', 'id'],
    ['--display-name', 'displayName'],
    ['--form', 'form'],
    ['--model', 'model'],
    ['--task-id', 'taskId'],
    ['--python', 'python'],
    ['--packs-dir', 'packsDir'],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (valueFlags.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--'))
        throw new ImportRefusal('usage', `${arg} 需要一个值`, 2);
      options[valueFlags.get(arg)] = value;
      index += 1;
    } else throw new ImportRefusal('usage', `未知参数：${arg}`, 2);
  }
  if (options.help) return options;

  const usageProblem = (message) => new ImportRefusal('usage', message, 2);
  if (!options.id) throw usageProblem('--id 必填（小写短横线 slug，例如 unitree-a1）');
  if (!SLUG.test(options.id)) throw usageProblem(`--id 必须是小写短横线 slug：${options.id}`);
  if (!options.form) throw usageProblem('--form 必填（wheeled|legged|arm|humanoid|other）');
  if (!FORMS.includes(options.form))
    throw usageProblem(`--form 必须是 ${FORMS.join(' | ')}：${options.form}`);
  if (!options.model) throw usageProblem('--model 必填（scene.xml 或模型目录）');
  options.taskId = options.taskId || `${options.id}-pose-hold`;
  if (!SLUG.test(options.taskId))
    throw usageProblem(`--task-id 必须是小写短横线 slug：${options.taskId}`);
  if (RESERVED_TASK_IDS.has(options.taskId))
    throw usageProblem(`--task-id 不能用平台保留的短 id：${options.taskId}`);
  options.displayName = options.displayName.replace(/\s+/g, ' ').trim();
  if (
    [...options.displayName].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw usageProblem('--display-name 不能包含控制字符');
  if (options.displayName.length > 120) throw usageProblem('--display-name 不能超过 120 个字符');
  if (!options.python.trim()) throw usageProblem('--python 不能为空');
  options.packsDir = path.resolve(options.packsDir);
  return options;
}

let jsonOutput = false;

/** Progress and diagnostics: stderr in --json mode, so stdout carries only the summary. */
function note(message) {
  const line = `${TAG} ${message}`;
  if (jsonOutput) process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

function say(message) {
  process.stdout.write(`${message}\n`);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

function isModelXml(name) {
  return /\.xml$/i.test(name) && !name.startsWith('._') && !/mjx/i.test(name);
}

/**
 * The entry MJCF: the file itself, or `scene.xml` in the directory, or the
 * directory's only top-level `*.xml` (MJX alternates and AppleDouble copies do
 * not count as candidates).
 */
function locateScene(modelArgument) {
  const resolved = path.resolve(modelArgument);
  if (!fs.existsSync(resolved))
    throw new ImportRefusal('model-missing', `--model 不存在：${modelArgument}`);
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (!/\.xml$/i.test(resolved))
      throw new ImportRefusal('model-not-mjcf', `--model 文件必须是 MJCF（.xml）：${resolved}`);
    return resolved;
  }
  if (!stat.isDirectory())
    throw new ImportRefusal('model-not-mjcf', `--model 必须是 MJCF 文件或模型目录：${resolved}`);
  const scene = path.join(resolved, 'scene.xml');
  if (isRegularFile(scene)) return scene;
  const candidates = fs
    .readdirSync(resolved)
    .filter((name) => isModelXml(name) && isRegularFile(path.join(resolved, name)))
    .sort();
  if (candidates.length === 1) return path.join(resolved, candidates[0]);
  const detail =
    candidates.length === 0
      ? '没有 scene.xml，也没有顶层 *.xml'
      : `没有 scene.xml，且顶层有多个 *.xml（${candidates.join(', ')}）；请用 --model 直接指定入口文件`;
  throw new ImportRefusal('model-entry-ambiguous', `无法确定模型入口：${resolved} ${detail}`);
}

/** `unitree_a1` → `Unitree A1`: a label derived from the folder, not a claim about the robot. */
function displayNameOf(modelName) {
  return modelName
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function collectModelFiles(modelDir) {
  const found = { xml: [], attribution: [], assets: [], topLevel: [], skipped: [] };
  const visit = (directory, relative) => {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const skip = (reason) => found.skipped.push({ file: relativePath, reason });
      if (entry.name === '.DS_Store') skip('macos-metadata');
      else if (entry.name.startsWith('._')) skip('appledouble');
      else if (entry.name.startsWith('.')) skip('hidden');
      else if (entry.name === '__pycache__') skip('python-cache');
      else if (/mjx/i.test(entry.name)) skip('mjx');
      else if (entry.isSymbolicLink()) skip('symlink');
      else if (entry.isDirectory()) visit(path.join(directory, entry.name), relativePath);
      else if (!entry.isFile()) skip('not-a-regular-file');
      else if (/\.xml$/i.test(entry.name)) found.xml.push(relativePath);
      else if (!relative && ATTRIBUTION_NAME.test(entry.name)) found.attribution.push(relativePath);
      else if (relative) found.assets.push(relativePath);
      else found.topLevel.push(relativePath);
    }
  };
  visit(modelDir, '');
  return found;
}

/** Basenames named by an attribute of the model's XML (`file="trunk_A1.png"` and the like). */
function referencedBasenames(modelDir, xmlFiles) {
  const basenames = new Set();
  const attribute = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const relative of xmlFiles) {
    const text = fs.readFileSync(path.join(modelDir, ...relative.split('/')), 'utf8');
    for (const match of text.matchAll(attribute)) {
      const value = (match[2] ?? match[3] ?? '').trim();
      // A file reference is a path, or a bare name with an extension.
      if (!value) continue;
      if (!/[\\/]/.test(value) && !/\.[A-Za-z0-9]{1,12}$/.test(value)) continue;
      basenames.add(path.posix.basename(value.replace(/\\/g, '/')));
    }
  }
  return basenames;
}

/**
 * What travels with the pack: every MJCF file, the attribution files and the
 * asset directories. A PNG is copied only when the model names it, so the
 * screenshot beside a Menagerie model stays behind while its texture does not;
 * a top-level file that is neither XML nor attribution travels only when the
 * model names it (an asset beside its XML, `meshdir="."`).
 */
function selectModelFiles(found, referenced) {
  const selected = [...found.xml, ...found.attribution];
  const skipped = [...found.skipped];
  const isNamed = (file) => referenced.has(path.posix.basename(file));
  for (const file of found.assets) {
    if (/\.png$/i.test(file) && !isNamed(file)) skipped.push({ file, reason: 'unnamed-png' });
    else selected.push(file);
  }
  for (const file of found.topLevel) {
    if (isNamed(file)) selected.push(file);
    else if (/\.png$/i.test(file)) skipped.push({ file, reason: 'unnamed-png' });
    else skipped.push({ file, reason: 'unnamed-top-level-file' });
  }
  return {
    selected: selected.sort(),
    skipped: skipped.sort((a, b) => a.file.localeCompare(b.file)),
  };
}

function sha256OfFile(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function engineRefusalDetail(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const refused = lines.find((line) => line.includes('REFUSED'));
  if (refused) return refused.replace(/^\[[^\]]+\]\s*REFUSED \(exit \d+\):\s*/, '');
  return lines.slice(-4).join(' | ') || '引擎没有给出原因';
}

/** What `generic-mjcf-ppo` derives from a model; refuses whatever the engine refuses. */
function runDescribe(python, sceneFile) {
  const result = spawnSync(python, [ENGINE_RUNNER, '--describe', '--mjcf', sceneFile], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: CHILD_TIMEOUT_MS,
  });
  if (result.error)
    throw new ImportRefusal(
      'python-unavailable',
      `无法运行 Python 解释器 ${python}：${result.error.message}`,
    );
  if (result.signal)
    throw new ImportRefusal(
      'engine-timeout',
      `引擎 --describe 被信号 ${result.signal} 终止（超时或崩溃）：${sceneFile}`,
    );
  if (result.status !== 0) {
    const code =
      { 2: 'python-dependency-missing', 3: 'model-refused', 4: 'task-config-refused' }[
        result.status
      ] ?? 'engine-failed';
    throw new ImportRefusal(
      code,
      `${ENGINE_ID} 引擎不能训练该模型（--describe 退出码 ${result.status}）：${engineRefusalDetail(result.stderr)}`,
    );
  }
  const text = String(result.stdout || '');
  const start = text.indexOf('{');
  let described;
  try {
    described = JSON.parse(start >= 0 ? text.slice(start) : text);
  } catch {
    throw new ImportRefusal(
      'engine-output-unreadable',
      `无法解析引擎 --describe 的输出：${text.slice(0, 200) || '(空)'}`,
    );
  }
  const observationSize = described?.observation?.size;
  const actionSize = described?.actuatorsUsed;
  if (!Number.isInteger(observationSize) || !Number.isInteger(actionSize))
    throw new ImportRefusal(
      'engine-output-unreadable',
      '引擎 --describe 没有给出 observation.size / actuatorsUsed',
    );
  if (observationSize > CONTRACT_DIMENSION_LIMIT || actionSize > CONTRACT_DIMENSION_LIMIT)
    throw new ImportRefusal(
      'contract-too-large',
      `引擎推导的策略维度超出契约上限 ${CONTRACT_DIMENSION_LIMIT}（观测 ${observationSize}，动作 ${actionSize}）`,
    );
  return described;
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

async function loadValidators() {
  try {
    const [adapter, catalog] = await Promise.all([
      import('../shared/robot-adapter.js'),
      import('../server/sim2real/robot-pack-catalog.ts'),
    ]);
    return {
      validateRobotAdapterManifest: adapter.validateRobotAdapterManifest,
      isExternalTrainingContract: catalog.isExternalTrainingContract,
      loadRobotPacks: catalog.loadRobotPacks,
    };
  } catch (error) {
    throw new ImportRefusal(
      'validator-unavailable',
      `无法加载共享校验器；请用 npm run import:robot 或 node --import tsx/esm 运行（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
}

/**
 * Mirror of the `external-gpu` branch of `scripts/verify-hardware-adapters.mjs`.
 * That gate reads `adapters/` of the working directory and needs at least two
 * profiles, so an external pack root cannot run it. For an in-repo import the
 * gate itself runs as well; the mirror keeps both kinds of root to one rule.
 */
function externalContractProblems(adapter) {
  const problems = [];
  if (adapter.ros !== undefined) problems.push('external contracts must not declare a ros block');
  if (!['diff-drive', 'omni-drive', 'joint', 'custom'].includes(adapter.actuator?.kind))
    problems.push('actuator.kind must be diff-drive, omni-drive, joint, or custom');
  if (!(adapter.policy?.observationSize > 0 && adapter.policy?.actionSize > 0))
    problems.push('policy dimensions required');
  if (
    !Array.isArray(adapter.capabilities) ||
    !adapter.capabilities.length ||
    adapter.capabilities.some((item) => typeof item !== 'string' || !item.trim())
  )
    problems.push('capabilities must be a non-empty string array');
  if (adapter.provenance?.mock !== true)
    problems.push('external contracts keep provenance.mock true');
  if (
    adapter.runtime?.actionOutput === 'joint-position-offset' &&
    adapter.actuator?.kind !== 'joint'
  )
    problems.push('joint-position-offset requires actuator.kind joint');
  return problems;
}

/** Runs the resolver with exactly one external pack root, whatever the caller's environment says. */
function withPackRootEnv(packRoot, run) {
  const previous = process.env.RDK_ROBOT_PACKS_DIR;
  process.env.RDK_ROBOT_PACKS_DIR = packRoot;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
    else process.env.RDK_ROBOT_PACKS_DIR = previous;
  }
}

/** A repository gate, run as the user would run it; null when it passes. */
function runGate(script, args, env = {}) {
  const argv = [script, ...args];
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', ...argv], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: CHILD_TIMEOUT_MS,
    env: { ...process.env, ...env },
  });
  const command = argv.join(' ');
  if (result.error) return `无法运行门禁 ${command}：${result.error.message}`;
  if (result.status === 0) return null;
  const tail = `${result.stdout || ''}\n${result.stderr || ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-6)
    .join(' | ');
  return `门禁 ${command} 未通过（退出码 ${result.status ?? result.signal}）：${tail}`;
}

/**
 * Re-reads what was written and judges it with the real validators: the shared
 * adapter contract, the task resolver (which turns the pack-relative model path
 * into an absolute one), the discovery catalog and the repository gates.
 */
function validateImport({ options, validators, modelDirectory, described }) {
  const problems = [];
  const adapterFile = path.join(options.packsDir, 'adapters', `${options.id}.json`);
  const adapter = JSON.parse(fs.readFileSync(adapterFile, 'utf8'));
  const fullContract = validators.validateRobotAdapterManifest(adapter);
  if (!fullContract.valid && !validators.isExternalTrainingContract(adapter))
    problems.push(`契约未通过校验：${fullContract.errors.join('; ') || '不是训练专用契约'}`);
  problems.push(...externalContractProblems(adapter));

  let resolved;
  try {
    resolved =
      options.packsDir === repositoryRoot
        ? resolveTaskPack(options.taskId)
        : withPackRootEnv(options.packsDir, () => resolveTaskPack(options.taskId));
  } catch (error) {
    problems.push(`任务包无法解析：${error instanceof Error ? error.message : String(error)}`);
  }
  if (resolved) {
    const modelPath = resolved.mjcfTask?.model?.path;
    if (resolved.recommendedEngine !== ENGINE_ID) problems.push('任务包没有推荐 generic-mjcf-ppo');
    if (typeof modelPath !== 'string' || !path.isAbsolute(modelPath) || !isRegularFile(modelPath))
      problems.push(`任务包解析出的模型路径不是存在的绝对路径：${String(modelPath)}`);
    else if (!modelPath.startsWith(`${modelDirectory}${path.sep}`))
      problems.push(`任务包解析出的模型路径不在机型包目录内：${modelPath}`);
    if (resolved.adapter?.policy?.observationSize !== described.observation.size)
      problems.push('契约观测维度与引擎推导值不一致');
    if (resolved.adapter?.policy?.actionSize !== described.actuatorsUsed)
      problems.push('契约动作维度与引擎推导值不一致');
  }

  const catalog = validators.loadRobotPacks({
    bypassCache: true,
    ...(options.packsDir === repositoryRoot ? {} : { extraDirs: [options.packsDir] }),
  });
  const robot = catalog.robots.find((item) => item.id === options.id);
  if (!robot) problems.push('机型目录里没有找到新导入的机型');
  else {
    if (robot.simulation?.modelState !== 'available') problems.push('机型包声明的仿真模型不可用');
    if (!robot.tasks.includes(options.taskId)) problems.push('机型包没有列出导入的任务');
    if (!robot.engines.includes(ENGINE_ID)) problems.push(`机型包没有声明 ${ENGINE_ID} 引擎`);
    if (robot.viewer !== 'mujoco-mjcf') problems.push('机型包没有声明 MuJoCo 3D 查看器');
    if (robot.boardRuntime !== 'none') problems.push('训练专用机型不应声明板端运行时');
    if (robot.verificationLevel !== 'template' || robot.mock !== true)
      problems.push('导入的机型必须是模板级且 mock=true');
  }
  for (const error of catalog.errors)
    if (error.includes(options.id)) problems.push(`机型目录报错：${error}`);

  const gateProblem = runGate(
    'scripts/verify-robot-packs.mjs',
    [
      ...(options.packsDir === repositoryRoot ? [] : ['--packs-dir', options.packsDir]),
      '--compile',
    ],
    { RDK_ROBOT_PACK_PYTHON: options.python },
  );
  if (gateProblem) problems.push(gateProblem);
  if (options.packsDir === repositoryRoot) {
    const adapterGateProblem = runGate('scripts/verify-hardware-adapters.mjs', []);
    if (adapterGateProblem) problems.push(adapterGateProblem);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Write phase
// ---------------------------------------------------------------------------

/** Every file and directory this run creates, so a failed import can be undone exactly. */
class Transaction {
  constructor() {
    this.files = [];
    this.directories = [];
  }

  ensureDirectory(directory) {
    const missing = [];
    let current = path.resolve(directory);
    while (!fs.existsSync(current)) {
      missing.unshift(current);
      current = path.dirname(current);
    }
    for (const item of missing) {
      fs.mkdirSync(item);
      this.directories.push(item);
    }
  }

  writeFile(file, value) {
    this.ensureDirectory(path.dirname(file));
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    this.files.push(file);
  }

  copyFile(source, target) {
    this.ensureDirectory(path.dirname(target));
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    this.files.push(target);
  }

  rollback() {
    for (const file of this.files) fs.rmSync(file, { force: true });
    for (const directory of [...this.directories].reverse()) {
      try {
        fs.rmdirSync(directory);
      } catch {
        // Not empty: something that is not ours is in there, and it stays.
      }
    }
    return this.files.length;
  }
}

/** Ids a pack root already declares, read from its JSON rather than from file names. */
function declaredIds(packRoot) {
  const ids = new Set();
  const jsonIn = (directory) => {
    const target = path.join(packRoot, directory);
    if (!fs.existsSync(target)) return [];
    return fs
      .readdirSync(target)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(target, name));
  };
  const collect = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const key of ['id', 'adapterId']) {
      if (typeof value[key] === 'string') ids.add(value[key]);
    }
    for (const key of ['adapters', 'tasks']) {
      if (Array.isArray(value[key])) for (const item of value[key]) ids.add(String(item));
    }
  };
  const read = (file) => {
    try {
      collect(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      // An unreadable file declares nothing; the catalog reports it separately.
    }
  };
  for (const file of [...jsonIn('adapters'), ...jsonIn('tasks')]) read(file);
  const robots = path.join(packRoot, 'robots');
  if (fs.existsSync(robots)) {
    for (const name of fs.readdirSync(robots)) read(path.join(robots, name, 'pack.json'));
  }
  return ids;
}

/** Refuses to overwrite: an existing adapter id, task id or robot directory is never replaced. */
function refuseCollisions(options) {
  const roots =
    options.packsDir === repositoryRoot ? [repositoryRoot] : [options.packsDir, repositoryRoot];
  const collisions = [];
  for (const packRoot of roots) {
    const show = (file) => `${path.relative(packRoot, file)}（包根目录 ${packRoot}）`;
    for (const [label, relative] of [
      ['契约', path.join('adapters', `${options.id}.json`)],
      ['任务包', path.join('tasks', `${options.taskId}.json`)],
      ['机型目录', path.join('robots', options.id)],
    ]) {
      if (fs.existsSync(path.join(packRoot, relative)))
        collisions.push(`${label}已存在：${show(path.join(packRoot, relative))}`);
    }
    const ids = declaredIds(packRoot);
    for (const [label, value] of [
      ['机型或契约 id', options.id],
      ['任务包 id', options.taskId],
    ]) {
      if (ids.has(value)) collisions.push(`${label} 已被占用：${value}（包根目录 ${packRoot}）`);
    }
  }
  if (collisions.length)
    throw new ImportRefusal(
      'id-collision',
      `拒绝覆盖已有内容：\n${collisions.map((item) => `  - ${item}`).join('\n')}\n换一个 --id / --task-id，或先移走旧文件。`,
    );
}

function summarizeSkipped(skipped) {
  const counts = new Map();
  for (const item of skipped) {
    const label = SKIP_REASONS[item.reason] ?? item.reason;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => `${label} ${count}`).join('、') || '无';
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function run(argv) {
  const options = parseArgs(argv);
  jsonOutput = options.json;
  if (options.help) {
    say(USAGE);
    return 0;
  }
  const validators = await loadValidators();
  const external = options.packsDir !== repositoryRoot;

  refuseCollisions(options);

  const sceneSource = locateScene(options.model);
  const modelSourceDirectory = path.dirname(sceneSource);
  const sceneName = path.basename(sceneSource);
  const sourceModelName = path.basename(modelSourceDirectory);
  // The folder name is kept (it is how the model is known upstream); a name
  // that would not make a clean path segment falls back to the robot id.
  const modelName = SAFE_MODEL_NAME.test(sourceModelName) ? sourceModelName : options.id;
  const displayName = options.displayName || displayNameOf(modelName);
  note(`模型：${sceneSource}`);

  // 1. The engine decides whether the model can be trained at all. Nothing is
  //    written before it agrees, and the dimensions come from its output.
  note(`运行 ${ENGINE_ID} --describe（${options.python}）…`);
  const described = runDescribe(options.python, sceneSource);
  const observationSize = described.observation.size;
  const actionSize = described.actuatorsUsed;
  note(
    `引擎推导：nq=${described.nq} nv=${described.nv}，可用执行器 ${actionSize}/${described.actuatorsInModel}，观测 ${observationSize}，控制 ${described.timing.controlHz} Hz`,
  );

  // 2. Copy the model, then prove the copy stands on its own.
  const found = collectModelFiles(modelSourceDirectory);
  const selection = selectModelFiles(found, referencedBasenames(modelSourceDirectory, found.xml));
  const sceneRelative = `models/${modelName}/${sceneName}`;
  if (!selection.selected.includes(sceneName))
    throw new ImportRefusal(
      'model-not-mjcf',
      `入口文件不会随包复制（${sceneName}）：它是 MJX 专用模型或被复制规则排除`,
    );

  const robotDirectory = path.join(options.packsDir, 'robots', options.id);
  const modelDirectory = path.join(robotDirectory, 'models', modelName);
  const scenePath = path.join(robotDirectory, ...sceneRelative.split('/'));
  const adapterPath = path.join(options.packsDir, 'adapters', `${options.id}.json`);
  const taskPath = path.join(options.packsDir, 'tasks', `${options.taskId}.json`);
  const packPath = path.join(robotDirectory, 'pack.json');
  const sceneSha256 = sha256OfFile(sceneSource);

  const transaction = new Transaction();
  try {
    let bytes = 0;
    for (const relative of selection.selected) {
      const target = path.join(modelDirectory, ...relative.split('/'));
      transaction.copyFile(path.join(modelSourceDirectory, ...relative.split('/')), target);
      bytes += fs.statSync(target).size;
    }
    note(
      `已复制 ${selection.selected.length} 个文件（${(bytes / 1024).toFixed(0)} KB）到 ${path.relative(options.packsDir, modelDirectory)}/；跳过 ${selection.skipped.length} 个（${summarizeSkipped(selection.skipped)}）`,
    );

    const copied = runDescribe(options.python, scenePath);
    if (copied.sha256 !== sceneSha256)
      throw new ImportRefusal('copy-mismatch', '复制后的入口文件摘要与源模型不一致');
    if (copied.observation.size !== observationSize || copied.actuatorsUsed !== actionSize)
      throw new ImportRefusal(
        'copy-mismatch',
        '复制后的模型推导出的策略维度与源模型不一致，模型没有完整带入',
      );
    if (copied.bundleFileCount !== described.bundleFileCount)
      throw new ImportRefusal(
        'copy-mismatch',
        `复制后的模型依赖文件数不同（源 ${described.bundleFileCount}，副本 ${copied.bundleFileCount}）：模型可能引用了目录之外的文件，无法随包分发`,
      );

    // 3. The three declarations: the engine's dimensions, template level, and
    //    no claim of contact with hardware.
    const observationAdapterId = `${options.id}-observation-v1`;
    const actionAdapterId = `${options.id}-action-v1`;
    const layout = described.observation.layout.map((block) => `${block.size} ${block.name}`);
    const unusedActuators = described.rejectedActuators.map(
      (item) => `${item.actuator}（${item.reason}）`,
    );
    const reference =
      described.reference.source === 'qpos0'
        ? '模型默认位形 qpos0'
        : `关键帧 ${described.reference.keyframe}`;
    const attribution = found.attribution.map((file) => path.posix.basename(file));
    const adapter = {
      schemaVersion: 1,
      id: options.id,
      displayName,
      board: { platform: 'external-gpu', family: 'external-mjcf', model: displayName },
      actuator: { kind: 'joint' },
      runtime: {
        decisionHz: DECISION_HZ,
        actionProjection: 'custom',
        actionOutput: 'joint-position-offset',
        observationLayout: described.observation.adapterId,
      },
      policy: { observationAdapterId, actionAdapterId, observationSize, actionSize },
      capabilities: ['simulation', 'training'],
      provenance: {
        kind: 'template',
        mock: true,
        note: `由 npm run import:robot 按 ${ENGINE_ID} 引擎 --describe 的输出生成：观测 ${observationSize} = ${layout.join(' + ')}，动作 ${actionSize}（模型共 ${described.actuatorsInModel} 个执行器${
          unusedActuators.length ? `，引擎未使用：${unusedActuators.join('、')}` : ''
        }）。动作是围绕参考姿态的归一化关节位置目标，幅度由任务包的 mjcfTask.action 决定。未接触任何硬件；本平台没有该机型的板端运行时，制品不可部署。`,
      },
    };
    const task = {
      schemaVersion: 1,
      id: options.taskId,
      displayName: `${displayName} 保持默认姿态`,
      kind: TASK_KIND,
      adapterId: options.id,
      observationAdapterId,
      actionAdapterId,
      recommendedEngine: ENGINE_ID,
      mjcfTask: { model: { path: sceneRelative, sha256: sceneSha256 } },
      provenance: {
        kind: 'task-pack',
        mock: true,
        note: `由 npm run import:robot 生成：只训练姿态保持，参考姿态取自${reference}；奖励、终止、评测与质量门均取 ${ENGINE_ID} 引擎默认值（见 docs/engines/generic-mjcf-ppo.md），劣于零动作基线的运行会被质量门判为未通过。`,
      },
    };
    const simulation = {
      engine: 'mujoco',
      model: { source: 'pack', path: sceneRelative, sha256: sceneSha256 },
    };
    if (Number.isInteger(described.timing.controlHz))
      simulation.controlHz = described.timing.controlHz;
    const pack = {
      schemaVersion: 1,
      id: options.id,
      displayName,
      description: `由 npm run import:robot 从 MuJoCo 模型目录 ${sourceModelName} 导入：平台用 ${ENGINE_ID} 为它训练姿态保持策略，并在 3D 查看器里回放；本平台不驱动这台机器人。`,
      form: options.form,
      adapters: [options.id],
      integration: { kind: 'core' },
      simulation,
      tasks: [options.taskId],
      engines: [ENGINE_ID],
      viewer: { kind: 'mujoco-mjcf' },
      board: {
        runtime: 'none',
        note: '本平台没有该机型的板端运行时：不驱动、不部署，训练制品仅作仿真证据。',
      },
      provenance: {
        kind: 'template',
        mock: true,
        note: `模板级：导入时只经 ${ENGINE_ID} 引擎 --describe 核对（模型可编译、有 ${actionSize} 个可用执行器），未做预检、仿真评测或真机验证。模型随包分发${
          attribution.length
            ? `，保留 ${attribution.join('、')} 用于署名`
            : '；源模型目录没有附带 LICENSE、README.md 或 CHANGELOG.md，分发前请自行确认模型的许可'
        }。`,
      },
      verification: { level: 'template', evidence: [] },
    };
    transaction.writeFile(adapterPath, adapter);
    transaction.writeFile(taskPath, task);
    transaction.writeFile(packPath, pack);

    // 4. Judge the result with the real validators, reading the files back.
    const problems = validateImport({ options, validators, modelDirectory, described });
    if (problems.length)
      throw new ImportRefusal(
        'validation-failed',
        `写入的内容未通过校验：\n${problems.map((item) => `  - ${item}`).join('\n')}`,
      );

    const verifyCommand = external
      ? `npm run verify:robot-packs -- --packs-dir ${shellQuote(options.packsDir)} --compile`
      : 'npm run verify:robot-packs -- --compile';
    const body = JSON.stringify({
      robotId: options.id,
      idempotencyKey: `${options.id}-run-1`,
    });
    const nextSteps = {
      catalog: 'GET /api/v1/duck/catalog/packs',
      env: external ? `RDK_ROBOT_PACKS_DIR=${shellQuote(options.packsDir)}` : null,
      viewer: `${STANDALONE_ORIGIN}/robot-viewer.html?robot=${options.id}`,
      training: `curl -X POST ${STANDALONE_ORIGIN}/api/v1/duck/runs -H 'content-type: application/json' -d '${body}'`,
      verify: verifyCommand,
    };
    const derivedLine = `nq=${described.nq} nv=${described.nv}，可用执行器 ${actionSize}/${described.actuatorsInModel}，观测 ${observationSize} = ${layout.join(' + ')}，动作 ${actionSize}，控制 ${described.timing.controlHz} Hz，参考姿态 ${described.reference.source}`;
    const summary = {
      ok: true,
      id: options.id,
      displayName,
      form: options.form,
      packsDir: options.packsDir,
      external,
      engine: ENGINE_ID,
      taskId: options.taskId,
      verification: { level: 'template', mock: true, deployable: false },
      files: {
        adapter: path.relative(options.packsDir, adapterPath),
        task: path.relative(options.packsDir, taskPath),
        pack: path.relative(options.packsDir, packPath),
        modelDirectory: path.relative(options.packsDir, modelDirectory),
        scene: sceneRelative,
      },
      model: {
        name: modelName,
        source: sceneSource,
        entry: sceneRelative,
        sha256: sceneSha256,
        fileCount: selection.selected.length,
        attribution,
        skipped: selection.skipped,
      },
      policy: {
        observationSize,
        actionSize,
        observationLayout: described.observation.layout,
        decisionHz: DECISION_HZ,
      },
      derived: {
        nq: described.nq,
        nv: described.nv,
        actuatorsUsed: actionSize,
        actuatorsInModel: described.actuatorsInModel,
        rejectedActuators: described.rejectedActuators,
        floatingBase: described.floatingBase,
        reference: described.reference.source,
        timing: described.timing,
      },
      nextSteps,
    };

    if (!attribution.length)
      note('提醒：源模型目录没有 LICENSE / README.md / CHANGELOG.md，分发前请确认模型许可。');
    for (const item of described.rejectedActuators)
      note(`提醒：引擎不控制执行器 ${item.actuator}（${item.reason}）`);
    if (!external)
      note('写入的是仓库根目录：这台机型随仓库分发，文件尚未提交；提交前请完成下面的核对。');

    if (jsonOutput) say(JSON.stringify(summary, null, 2));
    else {
      say(
        `${TAG} 已导入 ${options.id}（${displayName}，${options.form}）→ 包根目录 ${options.packsDir}`,
      );
      say(`  ${summary.files.adapter}`);
      say(`  ${summary.files.task}`);
      say(`  ${summary.files.pack}`);
      say(
        `  ${summary.files.modelDirectory}/（${selection.selected.length} 个文件，跳过 ${selection.skipped.length} 个：${summarizeSkipped(selection.skipped)}）`,
      );
      say(`  引擎推导：${derivedLine}`);
      say('下一步：');
      say(
        external
          ? `  1. 进入机型目录：设置 ${nextSteps.env} 后重启服务，GET /api/v1/duck/catalog/packs 的 robots 段出现 ${options.id}。`
          : `  1. 进入机型目录：重启服务后，GET /api/v1/duck/catalog/packs 的 robots 段出现 ${options.id}。`,
      );
      say(`  2. 3D 查看：${nextSteps.viewer}（standalone 默认地址，其它部署换成对应站点）`);
      say(`  3. 发起训练：${nextSteps.training}`);
      say(`  4. 核对：${nextSteps.verify}`);
      say('  说明：该机型是模板级、训练专用（无板端运行时，制品不可部署）；训练任务只有姿态保持。');
    }
    return 0;
  } catch (error) {
    const removed = transaction.rollback();
    const undone = removed ? '（本次写入的文件已全部撤销）' : '';
    if (error instanceof ImportRefusal)
      throw new ImportRefusal(error.code, `${error.message}${undone}`, error.exitCode);
    throw new ImportRefusal(
      'import-failed',
      `${error instanceof Error ? error.message : String(error)}${undone}`,
    );
  }
}

async function main() {
  jsonOutput = process.argv.slice(2).includes('--json');
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    const refusal = error instanceof ImportRefusal ? error : null;
    const message = refusal
      ? refusal.message
      : `导入失败：${error instanceof Error ? error.stack : String(error)}`;
    if (jsonOutput) {
      say(
        JSON.stringify(
          { ok: false, error: { code: refusal?.code ?? 'import-failed', message } },
          null,
          2,
        ),
      );
    }
    process.stderr.write(`${TAG} ${message}\n`);
    if (refusal?.code === 'usage') process.stderr.write(`${USAGE}\n`);
    process.exitCode = refusal ? refusal.exitCode : 1;
  }
}

await main();
