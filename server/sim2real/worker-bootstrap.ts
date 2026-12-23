import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export type WorkerBootstrapProfile = 'starter-cpu' | 'originman-gpu';
export type WorkerCudaMode = 'auto' | 'cu128' | 'cu126' | 'cu130' | 'cpu';
export type WorkerPipMirror = 'default' | 'tuna' | 'aliyun';

const ROOT = new URL('../../', import.meta.url);
const ROOT_PATH = fileURLToPath(ROOT);

const STARTER_FILES: Record<string, string> = {
  'install.py': 'services/sim2real-web/worker-bootstrap/install.py',
  'worker.mjs': 'services/sim2real-web/local-training-worker.mjs',
  'local-training-queue.mjs': 'services/sim2real-web/local-training-queue.mjs',
  'local-worker-probes.mjs': 'services/sim2real-web/local-worker-probes.mjs',
  'local-worker-reference-screen.mjs': 'services/sim2real-web/local-worker-reference-screen.mjs',
  'engines/starter-ppo/runner.py': 'engines/starter-ppo/runner.py',
  'engines/reward_vocabulary.py': 'engines/reward_vocabulary.py',
};

function originmanRuntimeFiles(): Record<string, string> {
  const entries: Record<string, string> = {
    ...STARTER_FILES,
    'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json':
      'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json',
    'engines/originman-straight/browser_scene.py': 'engines/originman-straight/browser_scene.py',
  };
  for (const dir of ['engines/originman-dance-ppo', 'engines/originman-reference-ppo']) {
    const abs = path.join(ROOT_PATH, dir);
    for (const name of readdirSync(abs).sort()) {
      if (!name.endsWith('.py') || name.startsWith('test_')) continue;
      const rel = `${dir}/${name}`;
      entries[rel] = rel;
    }
  }
  return entries;
}

/** The public payload contains source files only, with a digest-bound immutable URL. */
export function workerBootstrapBundle(profile: WorkerBootstrapProfile = 'starter-cpu') {
  const fileMap = profile === 'originman-gpu' ? originmanRuntimeFiles() : STARTER_FILES;
  const files = Object.fromEntries(
    Object.entries(fileMap).map(([name, source]) => [
      name,
      readFileSync(new URL(source, ROOT)).toString('base64'),
    ]),
  );
  const bytes = gzipSync(Buffer.from(JSON.stringify(files)));
  return {
    profile,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    fileNames: Object.keys(fileMap),
  };
}

function pythonCommand(program: string) {
  const encoded = Buffer.from(program).toString('base64');
  return `python3 -c 'import base64;exec(base64.b64decode("${encoded}"))'`;
}

/** Only validated IDs, a deployment-owned public key and a trusted bundle URL reach SSH. */
export function workerDeployCommand(input: {
  id: string;
  port: number;
  listenHost: string;
  publicKey: string;
  bundleUrl: string;
  sha256: string;
  profile?: WorkerBootstrapProfile;
  cuda?: WorkerCudaMode;
  bundleDir?: string;
  mirror?: WorkerPipMirror;
}) {
  const profile: WorkerBootstrapProfile = input.profile ?? 'starter-cpu';
  const cfgPayload: Record<string, unknown> = {
    port: input.port,
    id: input.id,
    host: input.listenHost,
    ...(profile !== 'starter-cpu' ? { profile } : {}),
    ...(input.cuda ? { cuda: input.cuda } : {}),
    ...(input.bundleDir ? { bundleDir: input.bundleDir } : {}),
    ...(input.mirror && input.mirror !== 'default' ? { mirror: input.mirror } : {}),
  };
  const requiredMembers =
    profile === 'originman-gpu'
      ? [
          'install.py',
          'worker.mjs',
          'local-training-queue.mjs',
          'local-worker-probes.mjs',
          'local-worker-reference-screen.mjs',
          'engines/starter-ppo/runner.py',
          'engines/originman-dance-ppo/adapter.py',
          'engines/originman-reference-ppo/adapter.py',
        ]
      : [
          'install.py',
          'worker.mjs',
          'local-training-queue.mjs',
          'local-worker-probes.mjs',
          'local-worker-reference-screen.mjs',
          'engines/starter-ppo/runner.py',
          'engines/reward_vocabulary.py',
        ];
  const memberCheck =
    profile === 'originman-gpu'
      ? `if not set(${JSON.stringify(requiredMembers)}).issubset(files) or any(n.startswith("/") or ".." in Path(n).parts for n in files): raise ValueError("bundle-files")`
      : `if set(files)!=set(${JSON.stringify(requiredMembers)}): raise ValueError("bundle-files")`;
  return pythonCommand(`import os,json,base64,gzip,hashlib,urllib.request,subprocess
from pathlib import Path
os.umask(0o077)
root=Path.home()/".local/share/rdk-learning/workers"/${JSON.stringify(input.id)}
root.mkdir(parents=True,exist_ok=True)
if root.is_symlink() or root.stat().st_uid!=os.getuid() or root.stat().st_mode&0o077: raise ValueError("private-root-required")
cfg=root/"config.json"
if not cfg.exists():
 u=${JSON.stringify(input.bundleUrl)}
 op=urllib.request.build_opener(urllib.request.ProxyHandler({})) if u.startswith(("http://127.0.0.1","http://localhost")) else urllib.request.build_opener()
 with op.open(u,timeout=30) as r: data=r.read(2000001)
 if len(data)>2000000 or hashlib.sha256(data).hexdigest()!=${JSON.stringify(input.sha256)}: raise ValueError("bundle-digest")
 files=json.loads(gzip.decompress(data))
 ${memberCheck}
 for name,content in files.items():
  target=root/name
  target.parent.mkdir(parents=True,exist_ok=True)
  target.write_bytes(base64.b64decode(content,validate=True))
 (root/"public.pem").write_text(${JSON.stringify(input.publicKey)})
 temporary=root/"config.pending"
 temporary.write_text(${JSON.stringify(JSON.stringify(cfgPayload))})
 os.replace(temporary,cfg)
log=(root/"install.log").open("ab")
subprocess.Popen(["python3",str(root/"install.py"),"install"],stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
print('RDK_WORKER_DEPLOYMENT={"state":"starting"}')
`);
}

export function workerStatusCommand(id: string) {
  return pythonCommand(`from pathlib import Path
import subprocess
p=Path.home()/".local/share/rdk-learning/workers"/${JSON.stringify(id)}/"install.py"
if p.is_file(): subprocess.run(["python3",str(p),"status"],check=True)
else: print('RDK_WORKER_DEPLOYMENT={"state":"missing"}')
`);
}
