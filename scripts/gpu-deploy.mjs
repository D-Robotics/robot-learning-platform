#!/usr/bin/env node

/**
 * `node scripts/gpu-deploy.mjs` — one-shot deploy of the local training worker
 * + starter-ppo / originman-dance-ppo / originman-reference-ppo engines to a
 * remote GPU machine.
 *
 * What it does (all over SSH, nothing runs on this Mac):
 *   1. verify SSH reachability (fail fast with an actionable message);
 *   2. rsync the runtime set (worker, engines, calibration, manifests, optional
 *      local OriginMan MuJoCo bundle via --bundle-dir);
 *   3. install the Python stack into a venv (CUDA PyTorch + numpy/onnx/onnxscript,
 *      plus scipy/mujoco/gymnasium/stable-baselines3/onnxruntime/imageio-ffmpeg
 *      for --profile originman|full);
 *   4. probe CUDA and print the honest device report the engine will produce;
 *   5. write ~/rdk-sim2real/worker.env with a random runner token (mode 0600);
 *   6. (optional) install a systemd user/system service, start it, and probe /healthz;
 *   7. (optional) write a mode-0600 local connection JSON for register-compute.
 *
 * Usage:
 *   node scripts/gpu-deploy.mjs --host <gpu-host> --port 22 --user <gpu-user> \
 *     [--profile starter|originman|full] [--cuda auto|cu128|cu124|cpu] \
 *     [--mirror default|tuna|aliyun] [--bundle-dir /path/to/originman-bundle] \
 *     [--worker-port 19091] [--dir ~/rdk-sim2real] [--service] \
 *     [--write-connection-file ~/.config/rdk-gpu-worker.json --name "My 5090" --runner-url https://.../train]
 *
 * The script never writes into the repo and never prints the generated token
 * into stdout logs (it prints only the env/connection file path).
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIP_MIRRORS = {
  tuna: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  aliyun: 'https://mirrors.aliyun.com/pypi/simple',
};

function parseArgs(argv) {
  const flags = {
    host: process.env.RDK_GPU_HOST || '',
    port: process.env.RDK_GPU_PORT || '22',
    workerPort: process.env.RDK_GPU_WORKER_PORT || '19091',
    user: process.env.RDK_GPU_USER || '',
    dir: process.env.RDK_GPU_DIR || '~/rdk-sim2real',
    profile: process.env.RDK_GPU_PROFILE || 'starter',
    cuda: process.env.RDK_GPU_CUDA || 'auto',
    mirror: process.env.RDK_GPU_MIRROR || 'default',
    bundleDir: process.env.RDK_GPU_BUNDLE_DIR || '',
    writeConnectionFile: '',
    runnerUrl: '',
    name: '',
    service: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--host') ((flags.host = next), i++);
    else if (arg === '--port') ((flags.port = next), i++);
    else if (arg === '--worker-port') ((flags.workerPort = next), i++);
    else if (arg === '--user') ((flags.user = next), i++);
    else if (arg === '--dir') ((flags.dir = next), i++);
    else if (arg === '--profile') ((flags.profile = next), i++);
    else if (arg === '--cuda') ((flags.cuda = next), i++);
    else if (arg === '--mirror') ((flags.mirror = next), i++);
    else if (arg === '--bundle-dir') ((flags.bundleDir = next), i++);
    else if (arg === '--write-connection-file') ((flags.writeConnectionFile = next), i++);
    else if (arg === '--runner-url') ((flags.runnerUrl = next), i++);
    else if (arg === '--name') ((flags.name = next), i++);
    else if (arg === '--service') flags.service = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: node scripts/gpu-deploy.mjs --host <ip> [--port 22] [--user <ssh-user>] [--dir ~/rdk-sim2real] ' +
          '[--profile starter|originman|full] [--cuda auto|cu128|cu126|cu130|cpu] [--mirror default|tuna|aliyun] ' +
          '[--bundle-dir <local-or-remote-path>] [--worker-port 19091] [--service] ' +
          '[--write-connection-file <abs-path> --name <label> --runner-url <url>]',
      );
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (
    !validHost(flags.host) ||
    !validUser(flags.user) ||
    !validPort(flags.port) ||
    !validPort(flags.workerPort) ||
    !validRemoteDir(flags.dir)
  ) {
    console.error(
      'invalid --host/--user/--port/--dir; use a host, SSH user, port 1-65535, and a simple absolute or ~/ remote directory',
    );
    process.exit(2);
  }
  if (!['starter', 'originman', 'full'].includes(flags.profile)) {
    console.error('invalid --profile; use starter, originman, or full');
    process.exit(2);
  }
  if (!['auto', 'cu128', 'cu126', 'cu130', 'cpu'].includes(flags.cuda)) {
    console.error('invalid --cuda; use auto, cu128, cu126, cu130, or cpu');
    process.exit(2);
  }
  if (!['default', 'tuna', 'aliyun'].includes(flags.mirror)) {
    console.error('invalid --mirror; use default, tuna, or aliyun');
    process.exit(2);
  }
  if (flags.bundleDir && !fs.existsSync(flags.bundleDir) && !validRemoteDir(flags.bundleDir)) {
    console.error(
      'invalid --bundle-dir; must be an existing local path or a safe absolute/~/ remote path',
    );
    process.exit(2);
  }
  if (flags.writeConnectionFile && !path.isAbsolute(flags.writeConnectionFile)) {
    console.error('invalid --write-connection-file; must be an absolute local path');
    process.exit(2);
  }
  if (flags.runnerUrl) {
    try {
      const parsed = new URL(flags.runnerUrl);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        !parsed.pathname.endsWith('/train')
      ) {
        throw new Error('bad url');
      }
    } catch {
      console.error('invalid --runner-url; must be an http(s) URL ending with /train');
      process.exit(2);
    }
  }
  return flags;
}

function validHost(value) {
  const host = String(value ?? '').trim();
  return (
    host.length > 0 &&
    host.length <= 253 &&
    (/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host) ||
      (/^\[?[0-9a-fA-F:]+\]?$/.test(host) && host.includes(':')))
  );
}

function validUser(value) {
  return /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(String(value ?? '').trim());
}

function validPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function validRemoteDir(value) {
  const dir = String(value ?? '').trim();
  // Remote paths are interpolated into fixed shell probes below. Keep the
  // accepted grammar deliberately narrow so quotes, substitutions, pipes and
  // command separators can never become part of a remote command.
  return (
    dir === '~' ||
    (dir.length > 0 && dir.length <= 240 && /^(?:~\/|\/)[a-zA-Z0-9._/@+-]+$/.test(dir))
  );
}

const flags = parseArgs(process.argv.slice(2));
const sshTarget = `${flags.user}@${flags.host}`;
const sshBase = [
  'ssh',
  '-o',
  'PreferredAuthentications=publickey',
  '-o',
  'PasswordAuthentication=no',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'BatchMode=yes',
  '-p',
  flags.port,
];

function ssh(command, { allowFail = false, timeout = 120_000 } = {}) {
  const run = spawnSync(sshBase[0], [...sshBase.slice(1), sshTarget, command], {
    encoding: 'utf8',
    timeout,
  });
  if (run.status !== 0 && !allowFail) {
    if (run.status === 255) {
      console.error(
        `\nSSH 连不上 ${sshTarget}:${flags.port}（publickey 被拒绝或机器不可达）。\n` +
          '  排查步骤：\n' +
          '  1. 机器是否已创建完成（云控制台看状态）；\n' +
          '  2. 本机公钥是否已加入服务器 authorized_keys：\n' +
          `     cat ~/.ssh/id_ed25519.pub → 上传到服务器 ~/.ssh/authorized_keys\n` +
          '  3. 手工验证: ' +
          sshBase.join(' ') +
          ' ' +
          sshTarget +
          ' echo ok',
      );
    }
    console.error(run.stderr || run.stdout || `ssh exited ${run.status}`);
    process.exit(1);
  }
  return run;
}

function step(name) {
  console.log(`\n[gpu-deploy] ${name}`);
}

// --- 1. reachability --------------------------------------------------------
step(`探测 SSH ${sshTarget}:${flags.port}`);
const echo = ssh('echo ok');
if (echo.stdout.trim() !== 'ok') {
  console.error('unexpected ssh output');
  process.exit(1);
}
console.log(`  ✓ 可达 (${echo.stdout.trim()})`);

// The worker rejects ~ paths (RDK_SIM2REAL_TRAIN_EXECUTABLE must be
// absolute), so resolve the deploy dir against the remote $HOME up front.
if (flags.dir.startsWith('~/') || flags.dir === '~') {
  const remoteHome = ssh('printf %s "$HOME"', { allowFail: true }).stdout.trim();
  if (remoteHome && remoteHome.startsWith('/')) {
    flags.dir = flags.dir === '~' ? remoteHome : remoteHome + flags.dir.slice(1);
    console.log(`  ✓ 部署目录解析为 ${flags.dir}`);
  }
}
let remoteNode = ssh(
  `for cand in "${flags.dir}/node/bin/node" /opt/node/bin/node "$(command -v node 2>/dev/null || true)"; do ` +
    `if [ -n "$cand" ] && [ -x "$cand" ]; then ` +
    `maj=$("$cand" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0); ` +
    `if [ "$maj" -ge 22 ] 2>/dev/null; then printf %s "$cand"; exit 0; fi; ` +
    `fi; done`,
  { allowFail: true },
).stdout.trim();
if (!remoteNode.startsWith('/')) {
  step('远端缺少 Node.js 22+，自动下载并校验安装 Node v24.15.0');
  const provisioned = ssh(
    `python3 -c '
import hashlib, io, pathlib, platform, tarfile, urllib.request
root = pathlib.Path(${JSON.stringify(flags.dir)})
targets = {
    "x86_64": ("x64", "472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6"),
    "aarch64": ("arm64", "f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0"),
}
if platform.system() != "Linux" or platform.machine() not in targets:
    raise SystemExit("unsupported platform for auto Node install")
arch, expected = targets[platform.machine()]
folder = "node-v24.15.0-linux-" + arch
url = "https://nodejs.org/dist/v24.15.0/" + folder + ".tar.xz"
with urllib.request.urlopen(url, timeout=120) as resp:
    data = resp.read(100_000_001)
if len(data) > 100_000_000 or hashlib.sha256(data).hexdigest() != expected:
    raise SystemExit("node digest mismatch")
dest = root / "node"
dest.mkdir(parents=True, exist_ok=True)
with tarfile.open(fileobj=io.BytesIO(data), mode="r:xz") as ar:
    for rel in ("bin/node", "LICENSE"):
        m = ar.getmember(folder + "/" + rel)
        out = dest / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(ar.extractfile(m).read())
(dest / "bin/node").chmod(0o755)
print(dest / "bin/node")
'`,
    { timeout: 180_000 },
  ).stdout.trim();
  remoteNode = provisioned.split('\n').pop() || '';
}
if (!remoteNode.startsWith('/')) {
  console.error('远端未找到可用的 Node.js 22+ 可执行文件');
  process.exit(1);
}
console.log(`  ✓ 远端 Node.js: ${remoteNode}`);

// --- 2. sync runtime files --------------------------------------------------
const includeOriginman = flags.profile === 'originman' || flags.profile === 'full';
step(`同步运行时文件到 ${flags.dir}（profile=${flags.profile}）`);
const files = [
  'services/sim2real-web/local-training-worker.mjs',
  'engines/starter-ppo/runner.py',
  'engines/reward_vocabulary.py',
  'examples/starter-ppo-manifest.json',
  'examples/local-engine-reference.mjs',
  'package.json',
];
if (includeOriginman) {
  files.push(
    'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json',
    'engines/originman-straight/browser_scene.py',
  );
  for (const dir of ['engines/originman-dance-ppo', 'engines/originman-reference-ppo']) {
    const abs = path.join(repoRoot, dir);
    for (const name of fs.readdirSync(abs).sort()) {
      if (!name.endsWith('.py') || name.startsWith('test_')) continue;
      files.push(`${dir}/${name}`);
    }
  }
}
const mkdirTargets = [
  `${flags.dir}/services/sim2real-web`,
  `${flags.dir}/engines/starter-ppo`,
  `${flags.dir}/examples`,
  ...(includeOriginman
    ? [
        `${flags.dir}/engines/originman-dance-ppo`,
        `${flags.dir}/engines/originman-reference-ppo`,
        `${flags.dir}/engines/originman-straight`,
        `${flags.dir}/plugins/rdk-robot-learning-platform/references`,
      ]
    : []),
];
ssh(`mkdir -p ${mkdirTargets.join(' ')}`);
const sshShell = `ssh -p ${flags.port} -o BatchMode=yes -o ConnectTimeout=10`;
// --relative keeps each file's repository-relative subpath on the target,
// so runner.py lands at <dir>/engines/starter-ppo/runner.py (not flattened).
const synced =
  spawnSync(
    'rsync',
    [
      '-az',
      '--checksum',
      '--relative',
      '-e',
      sshShell,
      ...files.map((f) => path.join(repoRoot, f)),
      `${sshTarget}:${flags.dir}/`,
    ],
    { encoding: 'utf8', timeout: 180_000 },
  ).status === 0;
if (!synced) {
  // rsync may be unavailable on either side.  Some managed GPU hosts expose
  // an SFTP implementation that rejects files larger than 32 KiB, so prefer a
  // plain SSH stdin stream over scp for the fallback path.
  for (const file of files) {
    ssh(`mkdir -p ${flags.dir}/$(dirname ${file})`);
    const streamed = spawnSync(
      sshBase[0],
      [...sshBase.slice(1), sshTarget, `cat > ${flags.dir}/${file}`],
      {
        input: fs.readFileSync(path.join(repoRoot, file)),
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    if (streamed.status !== 0) {
      console.error(streamed.stderr || `ssh upload failed for ${file}`);
      process.exit(1);
    }
  }
}
console.log(`  ✓ 已同步 ${files.length} 个 worker 与引擎文件`);

// --- 2b. optional OriginMan MuJoCo bundle -----------------------------------
let remoteBundleDir = '';
if (includeOriginman) {
  if (flags.bundleDir && fs.existsSync(flags.bundleDir)) {
    const localScene = path.join(flags.bundleDir, 'model', 'scene.xml');
    if (!fs.existsSync(localScene)) {
      console.error(`本地 --bundle-dir 缺少 model/scene.xml: ${flags.bundleDir}`);
      process.exit(2);
    }
    step(`同步本地 OriginMan MuJoCo 素材包到 ${flags.dir}/originman-bundle`);
    ssh(`mkdir -p ${flags.dir}/originman-bundle`);
    const bundleSync = spawnSync(
      'rsync',
      [
        '-az',
        '--delete',
        '-e',
        sshShell,
        `${flags.bundleDir.replace(/\/+$/, '')}/`,
        `${sshTarget}:${flags.dir}/originman-bundle/`,
      ],
      { encoding: 'utf8', timeout: 300_000 },
    );
    if (bundleSync.status !== 0) {
      console.error(bundleSync.stderr || 'OriginMan 素材包 rsync 失败');
      process.exit(1);
    }
    remoteBundleDir = `${flags.dir}/originman-bundle`;
    console.log(`  ✓ 素材包已同步至 ${remoteBundleDir}`);
  } else {
    const probeCandidates = [
      ...(flags.bundleDir ? [flags.bundleDir] : []),
      `${flags.dir}/originman-bundle`,
      '$HOME/originman-dance-bundle',
      '/opt/originman-dance-bundle',
      '/root/originman-dance-bundle',
    ];
    const probeCmd = probeCandidates
      .map(
        (p) =>
          `if [ -f "${p}/model/scene.xml" ] && [ -f "${p}/model/model-manifest.json" ]; then realpath "${p}" 2>/dev/null || echo "${p}"; exit 0; fi`,
      )
      .join('; ');
    const found = ssh(probeCmd, { allowFail: true }).stdout.trim().split('\n').pop();
    if (found && found.startsWith('/')) {
      remoteBundleDir = found;
      console.log(`  ✓ 检测到远端 OriginMan 素材包: ${remoteBundleDir}`);
    } else {
      console.log(
        '  ! 未检测到 OriginMan MuJoCo 素材包（可加 --bundle-dir <本地或远端目录> 一并部署，否则 OriginMan 引擎启动时需补设 RDK_ORIGINMAN_DANCE_BUNDLE_DIR）',
      );
    }
  }
}

// --- 3. python stack --------------------------------------------------------
step(
  includeOriginman
    ? '安装/检查 Python 训练栈（venv + CUDA PyTorch + MuJoCo + SB3 + ONNX）'
    : '安装/检查 Python 训练栈（venv + numpy/onnx/onnxscript + CUDA torch）',
);
const mirrorFlag = PIP_MIRRORS[flags.mirror] ? `-i ${PIP_MIRRORS[flags.mirror]}` : '';
const torchVersion = includeOriginman ? 'torch==2.9.1' : 'torch';
const torchInstallSnippet =
  flags.cuda === 'cpu'
    ? `.venv/bin/pip install -q ${torchVersion} --index-url https://download.pytorch.org/whl/cpu`
    : flags.cuda === 'cu128' || flags.cuda === 'cu126' || flags.cuda === 'cu130'
      ? `.venv/bin/pip install -q ${torchVersion} --index-url https://download.pytorch.org/whl/${flags.cuda}`
      : // The PyPI "torch" wheel is CPU-only; a machine with an NVIDIA driver
        // needs the CUDA build or torch.cuda.is_available() stays false.
        // PyTorch 2.9.1 publishes cu126 / cu128 / cu130 wheels (no cu124).
        '(if command -v nvidia-smi >/dev/null 2>&1; then ' +
        'cuda_ver=$(nvidia-smi 2>/dev/null | sed -n "s/.*CUDA Version: \\([0-9]*\\.[0-9]*\\).*/\\1/p" | head -n1); ' +
        'whl=cu128; case "$cuda_ver" in 12.[01234567]*) whl=cu126 ;; esac; ' +
        `.venv/bin/pip install -q ${torchVersion} --index-url "https://download.pytorch.org/whl/$whl"; ` +
        `else .venv/bin/pip install -q ${torchVersion} --index-url https://download.pytorch.org/whl/cpu; fi)`;
const extraPkgs = includeOriginman
  ? 'numpy==2.0.2 scipy==1.13.1 mujoco==3.3.7 gymnasium==0.29.1 stable-baselines3==2.7.1 onnx==1.19.1 onnxscript==0.7.2'
  : 'numpy onnx onnxscript';
const optionalPkgsCmd = includeOriginman
  ? `.venv/bin/pip install -q ${mirrorFlag} onnxruntime imageio imageio-ffmpeg >/dev/null 2>&1 || true; `
  : '';
const verifyImport = includeOriginman
  ? 'import numpy, scipy, mujoco, gymnasium, stable_baselines3, torch, onnx, onnxscript; print("stack-ok")'
  : 'import numpy, torch, onnx; print("stack-ok")';
const pySetup = ssh(
  `cd ${flags.dir} && ` +
    'if [ ! -x .venv/bin/python ]; then python3 -m venv .venv 2>/dev/null || (python3 -m pip install --user virtualenv && python3 -m virtualenv .venv); fi && ' +
    '.venv/bin/python -m pip install -q --upgrade pip && ' +
    `${torchInstallSnippet} 2>&1 | tail -1 || true; ` +
    `.venv/bin/pip install -q ${mirrorFlag} ${extraPkgs} 2>&1 | tail -1 || true; ` +
    optionalPkgsCmd +
    `.venv/bin/python -c '${verifyImport}'`,
  { allowFail: true, timeout: 1_800_000 },
);
const stackOk = pySetup.stdout.includes('stack-ok');
if (!stackOk) {
  console.log(
    `  ! Python 栈安装未完成（可稍后在服务器上手动运行: ${flags.dir}/.venv/bin/pip install ${mirrorFlag} ${extraPkgs} && ${flags.dir}/.venv/bin/pip install ${torchVersion} --index-url https://download.pytorch.org/whl/cu128）`,
  );
} else {
  console.log(
    includeOriginman
      ? '  ✓ PyTorch + MuJoCo + Gymnasium + SB3 + ONNX 全套训练栈就绪'
      : '  ✓ numpy + onnx + torch 就绪',
  );
}

// --- 4. CUDA probe ----------------------------------------------------------
step('探测 CUDA GPU');
const cudaProbe = ssh(
  `cd ${flags.dir} && .venv/bin/python -c "import torch; print(torch.cuda.is_available() and torch.cuda.get_device_name(0) or \\"no-cuda\\")" 2>/dev/null || echo no-torch`,
  { allowFail: true },
);
const cudaName = cudaProbe.stdout.trim().split('\n').pop();
const hasCuda = cudaName !== 'no-cuda' && cudaName !== 'no-torch';
console.log(
  hasCuda
    ? `  ✓ ${cudaName} — 引擎将在 GPU 上训练（result.cuda=true）`
    : '  ✗ 未检测到 CUDA — 引擎会退回 CPU 并如实上报 cuda=false',
);

let mujocoGl = hasCuda ? 'egl' : 'osmesa';
if (includeOriginman) {
  const glProbe = ssh(
    `cd ${flags.dir} && .venv/bin/python -c '
import os, subprocess, sys
code = "import mujoco; m=mujoco.MjModel.from_xml_string(\\"<mujoco><worldbody><geom type=\\\\\\"box\\\\\\" size=\\\\\\"0.1 0.1 0.1\\\\\\"/></worldbody></mujoco>\\"); r=mujoco.Renderer(m,32,32); r.close(); print(\\"GL_OK\\")"
for cand in (${hasCuda ? '"egl","osmesa"' : '"osmesa","egl"'}):
    p = subprocess.run([sys.executable, "-c", code], env={**os.environ, "MUJOCO_GL": cand}, capture_output=True, text=True)
    if p.returncode == 0 and "GL_OK" in p.stdout:
        print(cand); break
' 2>/dev/null || true`,
    { allowFail: true, timeout: 30_000 },
  );
  const probedGl = glProbe.stdout.trim().split('\n').pop();
  if (probedGl === 'egl' || probedGl === 'osmesa') {
    mujocoGl = probedGl;
    console.log(`  ✓ 离屏渲染实测通过: MUJOCO_GL=${mujocoGl}`);
  } else {
    mujocoGl = 'osmesa';
    console.log('  ! 未通过 EGL 离屏渲染自测，已保守回退 MUJOCO_GL=osmesa');
  }
}

// --- 5. worker env ----------------------------------------------------------
step('生成 worker 环境文件（含随机 runner token）');
const token = randomBytes(24).toString('hex');
const enginesMap = {
  'starter-ppo': {
    executable: `${flags.dir}/.venv/bin/python`,
    args: [`${flags.dir}/engines/starter-ppo/runner.py`],
  },
  ...(includeOriginman
    ? {
        'originman-dance-ppo': {
          executable: `${flags.dir}/.venv/bin/python`,
          args: [`${flags.dir}/engines/originman-dance-ppo/adapter.py`],
        },
        'originman-reference-ppo': {
          executable: `${flags.dir}/.venv/bin/python`,
          args: [`${flags.dir}/engines/originman-reference-ppo/adapter.py`],
        },
      }
    : {}),
};
const workerEnv = [
  `RDK_SIM2REAL_LOCAL_WORKER_HOST=0.0.0.0`,
  `RDK_SIM2REAL_LOCAL_WORKER_PORT=${flags.workerPort}`,
  `RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR=${flags.dir}/worker-data`,
  `RDK_SIM2REAL_TRAIN_EXECUTABLE=${flags.dir}/.venv/bin/python`,
  `RDK_SIM2REAL_TRAIN_ARGS_JSON='["${flags.dir}/engines/starter-ppo/runner.py"]'`,
  `RDK_SIM2REAL_TRAIN_ENGINES_JSON='${JSON.stringify(enginesMap)}'`,
  `RDK_SIM2REAL_MAX_CONCURRENT_JOBS=1`,
  `RDK_SIM2REAL_LOCAL_RUNNER_TOKEN=${token}`,
  `RDK_STARTER_ENGINE_DEVICE=auto`,
  ...(includeOriginman
    ? [
        `RDK_ORIGINMAN_DANCE_DEVICE=auto`,
        `MUJOCO_GL=${mujocoGl}`,
        ...(remoteBundleDir ? [`RDK_ORIGINMAN_DANCE_BUNDLE_DIR=${remoteBundleDir}`] : []),
      ]
    : []),
]
  .filter(Boolean)
  .join('\n');
const heredoc = `cat > ${flags.dir}/worker.env <<'EOF'\n${workerEnv}\nEOF\nchmod 600 ${flags.dir}/worker.env`;
ssh(heredoc);
console.log(`  ✓ ${flags.dir}/worker.env（随机 token 已写入远端 mode-600 文件）`);

if (flags.writeConnectionFile) {
  const connDir = path.dirname(flags.writeConnectionFile);
  fs.mkdirSync(connDir, { recursive: true, mode: 0o700 });
  const connPayload = {
    name: flags.name || (hasCuda ? `${cudaName} (${flags.host})` : `GPU ${flags.host}`),
    runnerUrl: flags.runnerUrl || `http://${flags.host}:${flags.workerPort}/train`,
    runnerToken: token,
    maxConcurrentJobs: 1,
  };
  fs.writeFileSync(flags.writeConnectionFile, JSON.stringify(connPayload, null, 2) + '\n', {
    mode: 0o600,
  });
  console.log(`  ✓ 已写入私有连接文件（mode 0600，未打印 token）: ${flags.writeConnectionFile}`);
  console.log(
    `    在 RDK Studio 对话中可直接登记并设为默认开发机：rdk_development_targets({ action: "register-compute", connectionFile: "${flags.writeConnectionFile}", setDefault: true })`,
  );
}

// --- 6. systemd (optional) --------------------------------------------------
if (flags.service) {
  step('安装并启动 systemd 服务 rdk-sim2real-worker');
  const nodeCommand = remoteNode;
  const unit = [
    '[Unit]',
    'Description=RDK Sim2Real GPU training worker',
    'After=network-online.target',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${flags.dir}`,
    `EnvironmentFile=${flags.dir}/worker.env`,
    `ExecStart=${nodeCommand} ${flags.dir}/services/sim2real-web/local-training-worker.mjs`,
    'Restart=on-failure',
    'RestartSec=3',
  ].join('\n');
  ssh(
    `mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/rdk-sim2real-worker.service <<'EOF'\n${unit}\n[Install]\nWantedBy=default.target\nEOF\n` +
      'started=0\n' +
      'if systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable --now rdk-sim2real-worker >/dev/null 2>&1 && systemctl --user restart rdk-sim2real-worker >/dev/null 2>&1; then ' +
      'systemctl --user is-active rdk-sim2real-worker && started=1; fi\n' +
      'if [ "$started" -ne 1 ] && [ "$(id -u)" = 0 ] && command -v systemctl >/dev/null 2>&1; then ' +
      `cat > /etc/systemd/system/rdk-sim2real-worker.service <<'EOF'\n${unit}\n[Install]\nWantedBy=multi-user.target\nEOF\n` +
      'if systemctl daemon-reload >/dev/null 2>&1 && systemctl enable --now rdk-sim2real-worker >/dev/null 2>&1 && systemctl restart rdk-sim2real-worker >/dev/null 2>&1; then ' +
      'systemctl is-active rdk-sim2real-worker && started=1; fi; fi\n' +
      'if [ "$started" -ne 1 ]; then ' +
      `if [ -f ${flags.dir}/worker.pid ]; then kill $(cat ${flags.dir}/worker.pid) 2>/dev/null || true; sleep 0.3; fi; ` +
      `(set -a; . ${flags.dir}/worker.env; set +a; node_bin=$(if [ -x ${nodeCommand} ]; then echo ${nodeCommand}; else command -v node; fi); nohup "$node_bin" ${flags.dir}/services/sim2real-web/local-training-worker.mjs >> ${flags.dir}/worker.log 2>&1 </dev/null & echo $! > ${flags.dir}/worker.pid); ` +
      `sleep 1; kill -0 $(cat ${flags.dir}/worker.pid); fi`,
  );
  console.log('  ✓ 服务已启动（systemd user、system service 或无 systemd 的后台 fallback）');
  const healthProbe = ssh(
    `python3 -c 'import time,urllib.request; env={k:v.strip().strip("\\x27\\"") for line in open("${flags.dir}/worker.env") if "=" in line for k,v in [line.split("=",1)]}; tok=env.get("RDK_SIM2REAL_LOCAL_RUNNER_TOKEN",""); url="http://127.0.0.1:${flags.workerPort}/healthz"; opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))\nfor _ in range(16):\n try:\n  req=urllib.request.Request(url, headers={"Authorization":"Bearer "+tok})\n  print(opener.open(req,timeout=3).read().decode()); raise SystemExit(0)\n except Exception:\n  time.sleep(0.5)\nraise SystemExit(1)'`,
    { allowFail: true, timeout: 20_000 },
  );
  if (healthProbe.status === 0 && healthProbe.stdout.trim()) {
    try {
      const h = JSON.parse(healthProbe.stdout.trim().split('\n').pop());
      console.log(
        `  ✓ Worker /healthz 就绪：engines=[${(h.engines || []).join(', ')}], cuda=${Boolean(h.cuda)}`,
      );
    } catch {
      console.log('  ✓ Worker /healthz 已响应');
    }
  } else {
    const logTail = ssh(`tail -n 20 ${flags.dir}/worker.log 2>/dev/null || true`, {
      allowFail: true,
    }).stdout.trim();
    console.error('  ✗ Worker /healthz 在 8 秒内未响应！请检查远端日志：');
    if (logTail) console.error(logTail);
    process.exit(1);
  }
} else {
  console.log('\n[gpu-deploy] 未指定 --service；手动启动方式：');
  console.log(`  ssh -p ${flags.port} ${sshTarget}`);
  console.log(
    `  cd ${flags.dir} && set -a && . ./worker.env && set +a && node services/sim2real-web/local-training-worker.mjs`,
  );
}

// --- final wiring instructions ---------------------------------------------
console.log('\n[gpu-deploy] 部署完成。把下面两行加进本机 web 服务器的 .env 并重启：');
console.log(
  `  RDK_SIM2REAL_LOCAL_RUNNER_URL=${flags.runnerUrl || `http://${flags.host}:${flags.workerPort}/train`}`,
);
// Never print the bearer into shell history, CI logs, or copied deployment
// transcripts.  It is already stored mode-600 in the remote worker.env;
// operators can transfer it through their existing secret-management path.
console.log(`  RDK_SIM2REAL_LOCAL_RUNNER_TOKEN=<copy securely from ${flags.dir}/worker.env>`);
console.log(
  `\n注意: worker 监听 0.0.0.0:${flags.workerPort}，token 是唯一防线；生产建议加防火墙/HTTPS 反代或 SSH 隧道：`,
);
console.log(
  `  ssh -p ${flags.port} -N -L ${flags.workerPort}:127.0.0.1:${flags.workerPort} ${sshTarget}  # 然后用 http://127.0.0.1:${flags.workerPort}/train`,
);
