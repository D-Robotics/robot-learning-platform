#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('./deploy-sim2real-production.sh', import.meta.url));
const source = fs.readFileSync(scriptPath, 'utf8');
const syntax = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
assert.equal(syntax.status, 0, syntax.stderr);
const remoteBlocks = [...source.matchAll(/<<'REMOTE'\n([\s\S]*?)\nREMOTE/g)].map(
  (match) => match[1],
);
assert.equal(
  remoteBlocks.length,
  6,
  'release preparation, entry checks, rollback, switch, probes, release pruning',
);
assert.doesNotMatch(
  source,
  /^npm ci\b/m,
  'production node_modules must not be installed on the build host',
);
assert.match(source, /tar czf "\$TARBALL" --exclude='node_modules'/);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sim2real-release-contract-'));

function bash(body, args = [], env = {}) {
  return spawnSync('bash', ['-s', '--', ...args], {
    input: `set -euo pipefail\n${body}\n`,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function functionSource(name) {
  const match = source.match(new RegExp(`(?:^|\\n)\\s*${name}\\(\\) \\{[\\s\\S]*?\\n\\s*\\}\\n`));
  assert.ok(match, `deploy script must define ${name}`);
  return match[0];
}

function write(relative, text = 'fixture') {
  const file = path.join(scratch, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

try {
  // An installed optional CPU worker joins the same release transaction;
  // an absent unit keeps the established two-service deployment unchanged.
  // The classroom starter worker is optional in the same way: installed units
  // are appended, absent units leave every expectation below untouched.
  const selectUnits = functionSource('select_deploy_units');
  const starterUnit = 'sim2real-starter-worker.service';
  const referenceUnit = 'sim2real-originman-reference-worker.service';
  const selectBody = `HOST=fixture; WEB_UNIT=sim2real-web.service; WORKER_UNIT=sim2real-mock-worker.service; CPU_WORKER_UNIT=sim2real-cpu-worker.service; STARTER_WORKER_UNIT=${starterUnit}; REFERENCE_WORKER_UNIT=${referenceUnit}
ssh() {
  if [[ "$*" == *${starterUnit}* ]]; then printf '%s' "$MOCK_STARTER_STATE"
  elif [[ "$*" == *${referenceUnit}* ]]; then printf '%s' "$MOCK_REFERENCE_STATE"
  else printf '%s' "$MOCK_LOAD_STATE"; fi
}
${selectUnits}
select_deploy_units`;
  const selectEnv = { MOCK_STARTER_STATE: 'not-found', MOCK_REFERENCE_STATE: 'not-found' };
  assert.equal(
    bash(selectBody, [], { ...selectEnv, MOCK_LOAD_STATE: 'not-found' }).stdout.trim(),
    'sim2real-web.service sim2real-mock-worker.service',
  );
  assert.equal(
    bash(selectBody, [], { ...selectEnv, MOCK_LOAD_STATE: 'loaded' }).stdout.trim(),
    'sim2real-web.service sim2real-mock-worker.service sim2real-cpu-worker.service',
  );
  assert.notEqual(bash(selectBody, [], { ...selectEnv, MOCK_LOAD_STATE: 'error' }).status, 0);
  assert.equal(
    bash(selectBody, [], {
      ...selectEnv,
      MOCK_STARTER_STATE: 'loaded',
      MOCK_LOAD_STATE: 'not-found',
    }).stdout.trim(),
    `sim2real-web.service sim2real-mock-worker.service ${starterUnit}`,
  );
  assert.equal(
    bash(selectBody, [], {
      ...selectEnv,
      MOCK_STARTER_STATE: 'loaded',
      MOCK_LOAD_STATE: 'loaded',
    }).stdout.trim(),
    `sim2real-web.service sim2real-mock-worker.service sim2real-cpu-worker.service ${starterUnit}`,
  );
  assert.equal(
    bash(selectBody, [], {
      MOCK_STARTER_STATE: 'loaded',
      MOCK_REFERENCE_STATE: 'loaded',
      MOCK_LOAD_STATE: 'loaded',
    }).stdout.trim(),
    `sim2real-web.service sim2real-mock-worker.service sim2real-cpu-worker.service ${starterUnit} ${referenceUnit}`,
  );
  assert.notEqual(
    bash(selectBody, [], { ...selectEnv, MOCK_STARTER_STATE: 'error' }).status,
    0,
    'an unreadable starter worker unit state must stop the deployment',
  );
  assert.notEqual(
    bash(selectBody, [], { ...selectEnv, MOCK_REFERENCE_STATE: 'error' }).status,
    0,
    'an unreadable reference worker unit state must stop the deployment',
  );
  assert.notEqual(
    bash(selectBody.replace('printf \'%s\' "$MOCK_LOAD_STATE"', 'return 255')).status,
    0,
  );
  assert.notEqual(
    bash(selectBody.replace('printf \'%s\' "$MOCK_STARTER_STATE"', 'return 255')).status,
    0,
  );
  assert.notEqual(
    bash(selectBody.replace('printf \'%s\' "$MOCK_REFERENCE_STATE"', 'return 255')).status,
    0,
  );

  const activationBody = `HOST=fixture; CPU_WORKER_UNIT=sim2real-cpu-worker.service
ssh() { printf '%s' "$MOCK_ACTIVE_STATE"; }
${functionSource('read_cpu_activation_state')}
read_cpu_activation_state`;
  assert.equal(bash(activationBody, [], { MOCK_ACTIVE_STATE: 'active' }).stdout.trim(), '1');
  for (const state of ['inactive', 'failed'])
    assert.equal(bash(activationBody, [], { MOCK_ACTIVE_STATE: state }).stdout.trim(), '0');
  for (const state of ['activating', 'deactivating', 'reloading', 'unknown'])
    assert.notEqual(bash(activationBody, [], { MOCK_ACTIVE_STATE: state }).status, 0);

  const externalSelection = `HOST=fixture; WEB_UNIT=sim2real-web.service; WORKER_UNIT=sim2real-mock-worker.service; CPU_WORKER_UNIT=sim2real-cpu-worker.service; STARTER_WORKER_UNIT=${starterUnit}; REFERENCE_WORKER_UNIT=${referenceUnit}
ssh() {
  if [[ "$*" == *${starterUnit}* ]]; then printf '%s' "$MOCK_STARTER_STATE"
  elif [[ "$*" == *${referenceUnit}* ]]; then printf '%s' "$MOCK_REFERENCE_STATE"
  elif [[ "$*" == *ActiveState* ]]; then printf '%s' "$MOCK_ACTIVE_STATE"; else printf '%s' "$MOCK_LOAD_STATE"; fi
}
${functionSource('read_cpu_activation_state')}
${selectUnits}
select_deploy_units`;
  const external = {
    EXTERNAL_CPU_WORKER: '1',
    MOCK_LOAD_STATE: 'loaded',
    MOCK_ACTIVE_STATE: 'inactive',
    MOCK_STARTER_STATE: 'not-found',
    MOCK_REFERENCE_STATE: 'not-found',
  };
  assert.equal(
    bash(externalSelection, [], external).stdout.trim(),
    'sim2real-web.service sim2real-mock-worker.service',
  );
  assert.notEqual(
    bash(externalSelection, [], { ...external, MOCK_ACTIVE_STATE: 'active' }).status,
    0,
  );
  assert.equal(
    bash(externalSelection, [], { ...external, MOCK_STARTER_STATE: 'loaded' }).stdout.trim(),
    `sim2real-web.service sim2real-mock-worker.service ${starterUnit}`,
    'the external CPU worker mode must not drop the installed starter worker',
  );
  assert.equal(
    bash(externalSelection, [], { ...external, MOCK_REFERENCE_STATE: 'loaded' }).stdout.trim(),
    `sim2real-web.service sim2real-mock-worker.service ${referenceUnit}`,
    'the external CPU worker mode must not drop the installed reference worker',
  );

  // A clean source overlay must ship new common helpers and retain configs,
  // while never replacing Linux dependency files with a developer's Mac venv.
  const engineRoot = path.join(scratch, 'engines');
  const validFiles = [
    'imitation_input.py',
    'act/train_act.py',
    'act/requirements.txt',
    'task-specs/task.json',
  ];
  for (const file of validFiles) write(`engines/${file}`, `new:${file}`);
  for (const file of [
    '.venv/bin/python',
    'act/venv/bin/python',
    'act/site-packages/module.py',
    'act/__pycache__/train_act.pyc',
    'act/checkpoints/model.pt',
    'act/evidence/policy.ts',
    'act/artifacts/model.onnx',
    'act/policy.onnx',
    'act/training-summary.json',
    'act/telemetry.jsonl',
    'act/outputs/data.npz',
    'act/logs/train.log',
    'act/.env',
    'act/model.safetensors',
  ])
    write(`engines/${file}`, 'must-not-ship');
  const engineArchive = path.join(scratch, 'engine-source.tar.gz');
  const packed = bash(`${functionSource('pack_engine_sources')}\npack_engine_sources "$1" "$2"`, [
    engineRoot,
    engineArchive,
  ]);
  assert.equal(packed.status, 0, packed.stderr);
  const archiveList = spawnSync('tar', ['tzf', engineArchive], { encoding: 'utf8' });
  assert.equal(archiveList.status, 0, archiveList.stderr);
  for (const file of validFiles)
    assert.ok(archiveList.stdout.includes(`./${file}`), `${file} must ship`);
  assert.doesNotMatch(
    archiveList.stdout,
    /\.venv|\/venv|site-packages|__pycache__|checkpoints|evidence|artifacts|policy\.onnx|training-summary|telemetry\.jsonl|outputs|train\.log|\.env|safetensors/,
  );

  const base = path.join(scratch, 'server');
  const previous = path.join(base, 'releases', 'previous');
  write('server/releases/previous/dist-server/engines/.venv/bin/python', 'linux-python');
  write('server/releases/previous/dist-server/engines/act/train_act.py', 'old-source');
  write('server/releases/previous/node_modules/rollback/sentinel', 'old-dependencies');
  fs.symlinkSync('releases/previous', path.join(base, 'current'));
  const packageRoot = path.join(scratch, 'package', 'next');
  write('package/next/dist-server/services/sim2real-web/server.js', 'void 0;');
  write('package/next/package.json', '{"name":"release-fixture","private":true}');
  const fixtureLock = '{"name":"release-fixture","lockfileVersion":3,"packages":{}}';
  write('package/next/package-lock.json', fixtureLock);
  // A legacy Mac dependency tree must never survive Linux release preparation.
  write('package/next/node_modules/mac-only-native/sentinel', 'must-not-survive');
  const npmCli = write(
    'fixture-npm-cli.cjs',
    `const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
assert.deepEqual(args.slice(0, -1), ['ci', '--omit=dev', '--include=optional', '--no-audit', '--no-fund', '--prefix']);
const root = args.at(-1);
assert.equal(process.env.PATH.split(path.delimiter)[0], path.dirname(process.execPath));
assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
if (process.env.INSTALL_MODE === 'install-failure') {
  console.error('registry credential must not reach deploy stdout');
  process.exit(42);
}
const moduleRoot = path.join(root, 'node_modules/@deepseek-ai/node-addon-system');
fs.mkdirSync(moduleRoot, { recursive: true });
fs.writeFileSync(path.join(moduleRoot, 'package.json'), JSON.stringify({
  name: '@deepseek-ai/node-addon-system', type: 'module', exports: { './flock': './flock.js' }
}));
fs.writeFileSync(path.join(moduleRoot, 'flock.js'), \`import fs from 'node:fs';
import { createRequire } from 'node:module';
export async function tryLockExclusive(fd) {
  fs.fstatSync(fd);
  fs.writeFileSync(process.env.NATIVE_TRACE, 'lock-called');
  if (process.env.INSTALL_MODE === 'missing-native') {
    createRequire(import.meta.url)('@deepseek-ai/node-addon-system-' + process.platform + '-' + process.arch + '/package.json');
  }
  if (process.env.INSTALL_MODE === 'native-failure') throw new Error('native lock failure');
}
\`);
`,
  );
  const nativeTrace = path.join(scratch, 'native-trace');
  const probeTmp = path.join(scratch, 'probe-tmp');
  fs.mkdirSync(probeTmp);
  fs.copyFileSync(engineArchive, path.join(packageRoot, 'engine-source.tar.gz'));
  const remoteArchive = path.join('/tmp', `sim2real-contract-${process.pid}-${Date.now()}.tar.gz`);
  const releaseTar = spawnSync(
    'tar',
    ['czf', remoteArchive, '-C', path.dirname(packageRoot), 'next'],
    { encoding: 'utf8' },
  );
  assert.equal(releaseTar.status, 0, releaseTar.stderr);
  try {
    const preparationArgs = [base, 'next', path.basename(remoteArchive), process.execPath, npmCli];
    const preparationEnv = { NATIVE_TRACE: nativeTrace, TMPDIR: probeTmp };
    // npm failure must stop before switching current, without printing a
    // registry credential. Merely importing flock must not pass a missing
    // platform binding: the probe must call its lazy native operation.
    for (const mode of ['install-failure', 'missing-native', 'native-failure']) {
      fs.rmSync(nativeTrace, { force: true });
      const failed = bash(remoteBlocks[0], preparationArgs, {
        ...preparationEnv,
        INSTALL_MODE: mode,
      });
      assert.notEqual(failed.status, 0, `${mode} must fail before activating the release`);
      assert.doesNotMatch(failed.stdout + failed.stderr, /registry credential/);
      assert.equal(fs.readlinkSync(path.join(base, 'current')), 'releases/previous');
      assert.equal(
        fs.statSync(path.join(base, 'releases/next/.release-install.log')).mode & 0o777,
        0o600,
        'failed install logs must be private',
      );
      assert.deepEqual(fs.readdirSync(probeTmp), [], 'probe files must be removed after failure');
      if (mode !== 'install-failure')
        assert.equal(fs.readFileSync(nativeTrace, 'utf8'), 'lock-called');
    }
    // Execute only the extracted filesystem-preparation heredoc locally. It
    // makes no SSH, HTTP, training, or systemd request.
    const prepared = bash(`umask 022\n${remoteBlocks[0]}`, preparationArgs, {
      ...preparationEnv,
      INSTALL_MODE: 'success',
    });
    assert.equal(prepared.status, 0, prepared.stderr);
    const installedModule = path.join(
      base,
      'releases/next/node_modules/@deepseek-ai/node-addon-system',
    );
    assert.equal(
      fs.statSync(installedModule).mode & 0o777,
      0o755,
      'service users must be able to traverse dependencies',
    );
    assert.equal(
      fs.statSync(path.join(installedModule, 'flock.js')).mode & 0o777,
      0o644,
      'service users must be able to read dependencies',
    );
    assert.equal(fs.readFileSync(nativeTrace, 'utf8'), 'lock-called');
    assert.deepEqual(fs.readdirSync(probeTmp), []);
    assert.equal(fs.existsSync(path.join(base, 'releases/next/.release-install.log')), false);
    assert.equal(
      fs.existsSync(path.join(base, 'releases/next/node_modules/mac-only-native')),
      false,
    );
    assert.equal(
      fs.readFileSync(path.join(base, 'releases/next/package-lock.json'), 'utf8'),
      fixtureLock,
    );
    assert.equal(
      fs.readFileSync(
        path.join(base, 'releases/next/dist-server/engines/act/train_act.py'),
        'utf8',
      ),
      'new:act/train_act.py',
    );
    assert.equal(
      fs.readFileSync(
        path.join(base, 'releases/next/dist-server/engines/imitation_input.py'),
        'utf8',
      ),
      'new:imitation_input.py',
    );
    assert.equal(
      fs.readFileSync(
        path.join(base, 'releases/next/dist-server/engines/.venv/bin/python'),
        'utf8',
      ),
      'linux-python',
    );
    assert.equal(
      fs.readFileSync(path.join(previous, 'dist-server/engines/act/train_act.py'), 'utf8'),
      'old-source',
    );
    assert.equal(
      fs.readFileSync(path.join(previous, 'node_modules/rollback/sentinel'), 'utf8'),
      'old-dependencies',
    );
    assert.equal(fs.readlinkSync(path.join(base, 'current')), 'releases/previous');
    assert.equal(fs.existsSync(path.join(base, 'releases/next/engine-source.tar.gz')), false);
  } finally {
    fs.rmSync(remoteArchive, { force: true });
  }

  // Reusing the active release name must fail before removing its rollback
  // contents, even if an operator reruns deployment at the same commit.
  const currentGuard = bash(remoteBlocks[0], [base, 'previous', 'absent.tar.gz', process.execPath]);
  assert.notEqual(currentGuard.status, 0);
  assert.match(currentGuard.stderr, /already current/);
  assert.equal(
    fs.readFileSync(path.join(previous, 'dist-server/engines/act/train_act.py'), 'utf8'),
    'old-source',
  );

  const twoUnits = 'sim2real-web.service sim2real-mock-worker.service';
  const threeUnits = `${twoUnits} sim2real-cpu-worker.service`;
  const remoteBash = functionSource('remote_bash');
  const unitFixture = `systemctl() {
  case "$2" in
    sim2real-web.service) printf 'ExecStart=/fixture/node %s/current/dist-server/services/sim2real-web/server.js\\n' "$BASE" ;;
    sim2real-mock-worker.service) printf 'ExecStart=/fixture/node %s/current/mock-local-worker.mjs\\n' "$BASE" ;;
    sim2real-cpu-worker.service) printf 'ExecStart=/fixture/node %s/current/local-training-worker.mjs\\n' "$BASE" ;;
    sim2real-starter-worker.service) printf 'ExecStart=/fixture/node %s/current/local-training-worker.mjs\\n' "$BASE" ;;
    sim2real-originman-reference-worker.service) printf 'ExecStart=/fixture/old-node /legacy/worker.mjs\\nExecStart=\\nExecStart=/fixture/node %s/current/local-training-worker.mjs\\n' "$BASE" ;;
    *) return 1 ;;
  esac
}`;
  write('server/releases/next/mock-local-worker.mjs', 'void 0;');
  assert.equal(
    bash(`${unitFixture}\n${remoteBlocks[1]}`, [base, 'next', ...twoUnits.split(' ')]).status,
    0,
  );
  const missingCpuEntry = bash(`${unitFixture}\n${remoteBlocks[1]}`, [
    base,
    'next',
    ...threeUnits.split(' '),
  ]);
  assert.notEqual(missingCpuEntry.status, 0);
  assert.match(missingCpuEntry.stderr, /sim2real-cpu-worker\.service/);
  const remoteEntrySection = source.slice(
    source.indexOf('echo "== [5/7]'),
    source.indexOf('echo "入口文件预检通过。"'),
  );
  const sshReparsedEntry = bash(
    `${unitFixture}
export -f systemctl
ssh() { shift 3; bash -c "$*"; }
${remoteBash}
HOST=fixture; BASE="$1"; RELEASE=next; read -r -a DEPLOY_UNITS <<< "$2"
${remoteEntrySection}`,
    [base, threeUnits],
  );
  assert.notEqual(
    sshReparsedEntry.status,
    0,
    'standard SSH joins and reparses arguments; missing CPU entry must still be rejected',
  );
  write('server/releases/next/local-training-worker.mjs', 'void 0;');
  assert.equal(
    bash(`${unitFixture}\n${remoteBlocks[1]}`, [base, 'next', ...threeUnits.split(' ')]).status,
    0,
  );
  // An installed starter and OriginMan reference worker join the same unit list everywhere.
  const fourUnits = `${threeUnits} ${starterUnit}`;
  const fiveUnits = `${fourUnits} ${referenceUnit}`;
  assert.equal(
    bash(`${unitFixture}\n${remoteBlocks[1]}`, [base, 'next', ...fourUnits.split(' ')]).status,
    0,
  );
  assert.equal(
    bash(`${unitFixture}\n${remoteBlocks[1]}`, [base, 'next', ...fiveUnits.split(' ')]).status,
    0,
  );
  const publicDir = 'dist-server/services/sim2real-web/public';
  const legacyClassroom = '<section id="originman-classroom-slot"></section>';
  write(`server/releases/previous/${publicDir}/index.html`, legacyClassroom);
  write(`server/releases/next/${publicDir}/index.html`, '<main></main>');
  const preflightWorkshop = () =>
    bash(`${unitFixture}\n${remoteBlocks[1]}`, [base, 'next', ...threeUnits.split(' ')]);
  assert.match(preflightWorkshop().stderr, /缺少 OriginMan 入口文件 workshop.html/);
  for (const asset of [
    'workshop-entry-page.mjs',
    'originman-reference.html',
    'experiment.html',
    'experiment-view.mjs',
  ])
    write(`server/releases/next/${publicDir}/${asset}`, 'fixture');
  write(`server/releases/next/${publicDir}/workshop.html`, '<main id="workshop-main"></main>');
  assert.match(preflightWorkshop().stderr, /新建入口必须统一到舞蹈 Workshop/);
  write(
    `server/releases/next/${publicDir}/workshop.html`,
    '<main id="dance-workshop-main"></main>',
  );
  assert.equal(preflightWorkshop().status, 0);
  fs.rmSync(path.join(base, 'releases', 'previous', publicDir, 'index.html'));
  assert.equal(
    [...source.matchAll(/"\$\{DEPLOY_UNITS\[@\]\}" <<'REMOTE'/g)].length,
    3,
    'the detected unit array must reach entry checks, switch and rollback',
  );
  assert.match(source, /PROBE_UNITS=\("\$\{DEPLOY_UNITS\[@\]\}"\)/);
  for (const units of [twoUnits, threeUnits, fourUnits]) {
    const restartTrace = path.join(scratch, 'restart-trace');
    fs.writeFileSync(restartTrace, '');
    const recovery = bash(
      `ln() { :; }
sleep() { :; }
systemctl() { if [ "$1" = restart ]; then printf '%s\\n' "$2" >> "$TRACE_FILE"; fi; }
${remoteBlocks[2]}`,
      [base, 'previous', '1', ...units.split(' ')],
      { TRACE_FILE: restartTrace },
    );
    assert.equal(recovery.status, 0, recovery.stderr);
    assert.deepEqual(fs.readFileSync(restartTrace, 'utf8').trim().split('\n'), units.split(' '));
  }
  const initialInstallTrace = path.join(scratch, 'initial-install-rollback-trace');
  const initialInstallRollback = bash(
    `ln() { :; }
sleep() { :; }
CPU_WAS_ACTIVE=0
systemctl() {
  case "$1" in
    restart|stop) printf '%s %s\\n' "$1" "$2" >> "$TRACE_FILE" ;;
    show) printf 'inactive\\n' ;;
  esac
}
${remoteBlocks[2]}`,
    [base, 'previous', '0', ...threeUnits.split(' ')],
    { TRACE_FILE: initialInstallTrace },
  );
  assert.equal(initialInstallRollback.status, 0, initialInstallRollback.stderr);
  assert.deepEqual(fs.readFileSync(initialInstallTrace, 'utf8').trim().split('\n'), [
    'restart sim2real-web.service',
    'restart sim2real-mock-worker.service',
    'stop sim2real-cpu-worker.service',
  ]);

  // Match OpenSSH's argv concatenation and the remote shell's second parse.
  // Unit arguments and a runtime path containing shell syntax stay literal.
  const injectionMarker = path.join(scratch, 'argument-injection-must-not-run');
  const runtimeArgument = `/fixture/node with space $(touch '${injectionMarker}')`;
  const npmArgument = `/fixture/npm cli $(touch '${injectionMarker}').js`;
  const reparsedArguments = bash(
    `ssh() { shift 3; bash -c "$*"; }
${remoteBash}
HOST=fixture
remote_bash "$@" <<'ARGUMENTS'
printf '<%s>\\n' "$@"
ARGUMENTS`,
    [runtimeArgument, npmArgument, ...threeUnits.split(' ')],
  );
  assert.equal(reparsedArguments.status, 0, reparsedArguments.stderr);
  assert.deepEqual(
    reparsedArguments.stdout.trim().split('\n'),
    [runtimeArgument, npmArgument, ...threeUnits.split(' ')].map((argument) => `<${argument}>`),
  );
  assert.equal(fs.existsSync(injectionMarker), false, 'SSH arguments must not execute shell code');

  // curl is replaced by a fixture binary. All probe tests are offline and
  // return status codes/health JSON; no endpoint or training request is touched.
  const bin = path.join(scratch, 'bin');
  const curl = write(
    'bin/curl',
    `#!/usr/bin/env bash
set -eu
endpoint=''
code_only=0
for argument in "$@"; do case "$argument" in http://*) endpoint=$argument ;; /dev/null) code_only=1 ;; esac; done
printf '%s\\n' "$endpoint" >> "$TRACE_FILE"
case "$endpoint" in
  *:18102/readyz) printf '%s' "\${READY_CODE:-200}" ;;
  *:18102/metrics) printf '%s' "\${METRICS_CODE:-200}" ;;
  *:19090/healthz) printf '%s' "\${WORKER_HEALTH_CODE:-200}" ;;
  *:19090/train) printf '%s' "\${WORKER_CODE:-400}" ;;
  *:19091/healthz)
    if [ "$code_only" = 1 ]; then printf '%s' "\${CPU_HEALTH_CODE:-200}";
    elif [ -n "\${CPU_HEALTH_BODY:-}" ]; then printf '%s' "$CPU_HEALTH_BODY";
    else printf '%s' '{"ok":true,"configured":true,"mode":"external-engine","engines":["offline-bc"]}'; fi ;;
  *:19091/train) printf '%s' "\${CPU_CODE:-401}" ;;
  *:19092/healthz)
    if [ "$code_only" = 1 ]; then printf '%s' "\${STARTER_HEALTH_CODE:-200}";
    elif [ -n "\${STARTER_HEALTH_BODY:-}" ]; then printf '%s' "$STARTER_HEALTH_BODY";
    else printf '%s' '{"ok":true,"configured":true,"mode":"external-engine","engines":["starter-ppo"]}'; fi ;;
  *:19092/train) printf '%s' "\${STARTER_CODE:-400}" ;;
  *:19188/healthz)
    if [ "$code_only" = 1 ]; then printf '%s' "\${REFERENCE_HEALTH_CODE:-200}";
    elif [ -n "\${REFERENCE_HEALTH_BODY:-}" ]; then printf '%s' "$REFERENCE_HEALTH_BODY";
    else printf '%s' '{"ok":true,"configured":true,"mode":"external-engine","engines":["originman-reference-ppo"]}'; fi ;;
  *:19188/train) printf '%s' "\${REFERENCE_CODE:-401}" ;;
  *) printf '200' ;;
esac
`,
  );
  fs.chmodSync(curl, 0o755);
  const trace = path.join(scratch, 'probe-trace');
  const probeEnv = { PATH: `${bin}:${process.env.PATH}`, TRACE_FILE: trace };
  const probeArgs = [process.execPath, ...twoUnits.split(' ')];
  for (const code of ['400', '422']) {
    fs.writeFileSync(trace, '');
    const probes = bash(remoteBlocks[4], probeArgs, { ...probeEnv, WORKER_CODE: code });
    assert.equal(probes.status, 0, probes.stderr);
    const calls = fs.readFileSync(trace, 'utf8');
    for (const endpoint of ['/healthz', '/readyz', '/metrics', '/train'])
      assert.ok(calls.includes(endpoint));
    assert.ok(!calls.includes(':19091/'), 'an absent CPU unit must never be probed');
    assert.ok(!calls.includes(':19092/'), 'an absent starter unit must never be probed');
    assert.ok(!calls.includes(':19188/'), 'an absent reference unit must never be probed');
  }
  for (const code of ['000', '200', '404', '500']) {
    const probes = bash(remoteBlocks[4], probeArgs, { ...probeEnv, WORKER_CODE: code });
    assert.notEqual(probes.status, 0, `worker HTTP ${code} must fail release acceptance`);
  }
  for (const env of [
    { READY_CODE: '503' },
    { METRICS_CODE: '403' },
    { WORKER_HEALTH_CODE: '500' },
  ]) {
    assert.notEqual(bash(remoteBlocks[4], probeArgs, { ...probeEnv, ...env }).status, 0);
  }
  assert.equal(bash(remoteBlocks[4], [...probeArgs, 'external-cpu-worker'], probeEnv).status, 0);
  assert.notEqual(
    bash(remoteBlocks[4], [...probeArgs, 'external-cpu-worker'], {
      ...probeEnv,
      CPU_HEALTH_CODE: '503',
    }).status,
    0,
  );
  const cpuArgs = [process.execPath, ...threeUnits.split(' ')];
  const readyCpu = JSON.stringify({
    ok: true,
    configured: true,
    mode: 'external-engine',
    engines: ['offline-bc'],
  });
  for (const code of ['400', '401', '422']) {
    fs.writeFileSync(trace, '');
    const probes = bash(remoteBlocks[4], cpuArgs, {
      ...probeEnv,
      CPU_CODE: code,
      CPU_HEALTH_BODY: readyCpu,
    });
    assert.equal(probes.status, 0, probes.stderr);
    assert.ok(fs.readFileSync(trace, 'utf8').includes(':19091/train'));
  }
  for (const code of ['000', '200', '403', '404', '500']) {
    assert.notEqual(
      bash(remoteBlocks[4], cpuArgs, { ...probeEnv, CPU_CODE: code, CPU_HEALTH_BODY: readyCpu })
        .status,
      0,
      `CPU worker HTTP ${code} must fail release acceptance`,
    );
  }
  for (const env of [
    { CPU_HEALTH_CODE: '503' },
    { CPU_HEALTH_BODY: '{"ok":true,"configured":true,"mode":"mock","engines":["smoke"]}' },
    {
      CPU_HEALTH_BODY:
        '{"ok":false,"configured":true,"mode":"external-engine","engines":["offline-bc"]}',
    },
    {
      CPU_HEALTH_BODY:
        '{"ok":true,"configured":false,"mode":"external-engine","engines":["offline-bc"]}',
    },
    { CPU_HEALTH_BODY: '{"ok":true,"configured":true,"mode":"external-engine","engines":[]}' },
    { CPU_HEALTH_BODY: 'invalid-json' },
  ]) {
    assert.notEqual(bash(remoteBlocks[4], cpuArgs, { ...probeEnv, ...env }).status, 0);
  }
  assert.match(remoteBlocks[4], /-d '\{\}'/, 'probe submits only a malformed empty request');

  // An installed starter worker is probed like the CPU worker: a real engine
  // must answer on 19092 and reject an empty request.
  const starterArgs = [process.execPath, ...fourUnits.split(' '), 'external-cpu-worker'];
  fs.writeFileSync(trace, '');
  const starterProbes = bash(remoteBlocks[4], starterArgs, probeEnv);
  assert.equal(starterProbes.status, 0, starterProbes.stderr);
  const starterCalls = fs.readFileSync(trace, 'utf8');
  for (const endpoint of [':19091/healthz', ':19091/train', ':19092/healthz', ':19092/train'])
    assert.ok(starterCalls.includes(endpoint), `${endpoint} must be probed`);
  for (const env of [
    { STARTER_HEALTH_CODE: '503' },
    { STARTER_CODE: '000' },
    { STARTER_CODE: '200' },
    { STARTER_CODE: '403' },
    { STARTER_CODE: '500' },
    { STARTER_HEALTH_BODY: '{"ok":true,"configured":true,"mode":"mock","engines":["smoke"]}' },
    {
      STARTER_HEALTH_BODY: '{"ok":true,"configured":true,"mode":"external-engine","engines":[]}',
    },
    { STARTER_HEALTH_BODY: 'invalid-json' },
  ])
    assert.notEqual(
      bash(remoteBlocks[4], starterArgs, { ...probeEnv, ...env }).status,
      0,
      `starter worker probe must fail release acceptance for ${JSON.stringify(env)}`,
    );

  // An installed OriginMan reference worker is probed on 19188 in the same release transaction.
  const referenceArgs = [process.execPath, ...fiveUnits.split(' ')];
  fs.writeFileSync(trace, '');
  const referenceProbes = bash(remoteBlocks[4], referenceArgs, probeEnv);
  assert.equal(referenceProbes.status, 0, referenceProbes.stderr);
  const referenceCalls = fs.readFileSync(trace, 'utf8');
  for (const endpoint of [
    ':19091/healthz',
    ':19091/train',
    ':19092/healthz',
    ':19092/train',
    ':19188/healthz',
    ':19188/train',
  ])
    assert.ok(referenceCalls.includes(endpoint), `${endpoint} must be probed`);
  for (const env of [
    { REFERENCE_HEALTH_CODE: '503' },
    { REFERENCE_CODE: '000' },
    { REFERENCE_CODE: '200' },
    { REFERENCE_CODE: '403' },
    { REFERENCE_CODE: '500' },
    { REFERENCE_HEALTH_BODY: '{"ok":true,"configured":true,"mode":"mock","engines":["smoke"]}' },
    {
      REFERENCE_HEALTH_BODY: '{"ok":true,"configured":true,"mode":"external-engine","engines":[]}',
    },
    { REFERENCE_HEALTH_BODY: 'invalid-json' },
  ])
    assert.notEqual(
      bash(remoteBlocks[4], referenceArgs, { ...probeEnv, ...env }).status,
      0,
      `reference worker probe must fail release acceptance for ${JSON.stringify(env)}`,
    );

  // Test the top-level failure branches with a shell-function SSH stub. A
  // restart/link failure must run rollback despite set -e.
  const switchSection = source.slice(
    source.indexOf('echo "== [6/7]'),
    source.indexOf('echo "== [7/7]'),
  );
  const healthSection = source.slice(
    source.indexOf('echo "== [7/7]'),
    source.lastIndexOf('rm -f "$TARBALL"\n'),
  );
  for (const section of [switchSection, healthSection]) {
    const recoveryTrace = path.join(scratch, 'rollback-trace');
    fs.writeFileSync(recoveryTrace, '');
    const failed = bash(
      `${remoteBash}
HOST=fixture; BASE=/fixture; RELEASE=next; WEB_UNIT=web; WORKER_UNIT=worker; DEPLOY_UNITS=(web worker); EXTERNAL_CPU_WORKER=0; NODE_BIN="${process.execPath}"
ssh() { cat >/dev/null; return 1; }
rollback_path="$1"
rollback() { printf 'rolled-back\\n' >> "$rollback_path"; }
${section}`,
      [recoveryTrace],
    );
    assert.notEqual(failed.status, 0);
    assert.equal(fs.readFileSync(recoveryTrace, 'utf8'), 'rolled-back\n');
  }

  const lock = path.join(scratch, 'lock');
  const releaseLock = functionSource('release_lock');
  const ownLock = bash(
    `${releaseLock}\nLOCK_DIR="$1"; mkdir "$LOCK_DIR"; printf '%s\\n' "$$" > "$LOCK_DIR/pid"; release_lock; test ! -e "$LOCK_DIR"`,
    [lock],
  );
  assert.equal(ownLock.status, 0, ownLock.stderr);
  const otherLock = bash(
    `${releaseLock}\nLOCK_DIR="$1"; mkdir "$LOCK_DIR"; printf '999999\\n' > "$LOCK_DIR/pid"; release_lock; test -f "$LOCK_DIR/pid"`,
    [lock],
  );
  assert.equal(otherLock.status, 0, otherLock.stderr);
  assert.match(source, /trap release_lock EXIT/);

  const nodeSetting = source.match(/^NODE_BIN=.*$/m)?.[0];
  assert.ok(nodeSetting);
  assert.equal(
    bash(`${nodeSetting}\nprintf '%s' "$NODE_BIN"`, [], { DEPLOY_NODE_BIN: '/fixture/node24' })
      .stdout,
    '/fixture/node24',
  );
  const npmSetting = source.match(/^NPM_CLI=.*$/m)?.[0];
  assert.ok(npmSetting);
  assert.equal(
    bash(`${npmSetting}\nprintf '%s' "$NPM_CLI"`, [], { DEPLOY_NPM_CLI: '/fixture/npm-cli.js' })
      .stdout,
    '/fixture/npm-cli.js',
  );

  // Release retention validation & pruning: keep newest N, always protect
  // current, rollback target, and any systemd-referenced release.
  const keepSection = source.match(/^KEEP_RELEASES=[\s\S]*?^esac$/m)?.[0];
  assert.ok(keepSection, 'deploy script must validate DEPLOY_KEEP_RELEASES');
  for (const valid of ['0', '1', '5']) {
    const res = bash(`${keepSection}\nprintf '%s' "$KEEP_RELEASES"`, [], {
      DEPLOY_KEEP_RELEASES: valid,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, valid);
  }
  for (const invalid of ['-1', 'abc', '5.5']) {
    assert.notEqual(
      bash(keepSection, [], { DEPLOY_KEEP_RELEASES: invalid }).status,
      0,
      `DEPLOY_KEEP_RELEASES=${invalid} must fail validation`,
    );
  }
  const pruneBase = path.join(scratch, 'prune-base');
  const releaseNames = [
    'robot-learning-20261120-aaa1111', // oldest, referenced by a pinned unit
    'robot-learning-20261121-bbb2222', // should be pruned
    'robot-learning-20261122-ccc3333', // rollback target (older than top-3, must survive)
    'robot-learning-20261123-ddd4444', // should be pruned
    'robot-learning-20261124-eee5555', // top 3 -> kept
    'robot-learning-20261125-fff6666', // top 3 -> kept
    'robot-learning-20261126-ggg7777', // current -> kept
  ];
  releaseNames.forEach((name, idx) => {
    const dir = path.join(pruneBase, 'releases', name);
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date(Date.UTC(2026, 10, 20 + idx, 12, 0, 0));
    fs.utimesSync(dir, ts, ts);
  });
  const unrelatedDir = path.join(pruneBase, 'releases', 'manual-snapshot');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  const pruneResult = bash(
    `systemctl() { printf 'ExecStart=/opt/node %s/releases/robot-learning-20261120-aaa1111/server.js\\n' "$BASE"; }\n${remoteBlocks[5]}`,
    [pruneBase, 'robot-learning-20261126-ggg7777', 'robot-learning-20261122-ccc3333', '3'],
  );
  assert.equal(pruneResult.status, 0, pruneResult.stderr);
  const remaining = fs.readdirSync(path.join(pruneBase, 'releases')).sort();
  assert.deepEqual(remaining, [
    'manual-snapshot',
    'robot-learning-20261120-aaa1111',
    'robot-learning-20261122-ccc3333',
    'robot-learning-20261124-eee5555',
    'robot-learning-20261125-fff6666',
    'robot-learning-20261126-ggg7777',
  ]);
  console.log(
    '[deploy-sim2real-production] PASS — Linux npm and native lazy-load gates; source overlay preserves venv; failed switch/probes roll back; locks release; old releases pruned safely',
  );
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
