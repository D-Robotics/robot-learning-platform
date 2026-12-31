import { spawnSync } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { workerInstallScript } from './worker-install-script.js';

const baseInput = {
  bundleUrl: 'https://platform.example.test/api/sim2real/compute-ssh/bundles/abc123',
  bundleSha256: 'a'.repeat(64),
  profile: 'originman-gpu' as const,
  port: 19091,
  workerId: 'worker',
  cuda: 'auto',
  mirror: 'default',
};

describe('workerInstallScript', () => {
  test('embeds the digest-pinned bundle and install options with shell-safe quoting', () => {
    const script = workerInstallScript(baseInput);
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain(
      "BUNDLE_SHA256='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'",
    );
    expect(script).toContain("WORKER_PROFILE='originman-gpu'");
    expect(script).toContain("WORKER_PORT='19091'");
    expect(script).toContain('python3 "$ROOT/install.py" install --force');
    expect(script).toContain('hashlib.sha256(data).hexdigest() != expected');
    expect(script).toContain('Worker 已就绪');
  });

  test('quotes hostile values instead of injecting shell syntax', () => {
    const script = workerInstallScript({
      ...baseInput,
      bundleUrl: "https://platform.example.test/x'; rm -rf / #",
      workerId: 'worker',
    });
    expect(script).toContain(`BUNDLE_URL='https://platform.example.test/x'"'"'; rm -rf / #'`);
    const check = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
    expect(check.status).toBe(0);
  });

  test('is syntactically valid POSIX shell for both profiles', () => {
    for (const profile of ['starter-cpu', 'originman-gpu'] as const) {
      const script = workerInstallScript({ ...baseInput, profile });
      const check = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
      expect(check.status, check.stderr).toBe(0);
    }
  });
});

function checkBootstrap(scenario: string) {
  const check = spawnSync('python3', ['-B', '-'], {
    encoding: 'utf8',
    timeout: 30_000,
    input: `
import json, os, subprocess, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, "services/sim2real-web/worker-bootstrap")
import install
${scenario}
`,
  });
  expect(check.status, check.stderr || check.error?.message).toBe(0);
}

test('a stale PID for a similarly named script cannot stop another process', () => {
  checkBootstrap(`
with tempfile.TemporaryDirectory() as tmp, patch("install.shutil.which", return_value=None):
    root = Path(tmp)
    (root / "process.json").write_text(json.dumps({"pid": 123456}))
    command = "/usr/bin/node " + str(root / "worker.mjs.bak")
    with patch("install.os.kill") as kill, patch("install.time.sleep"), patch("install.subprocess.run", return_value=subprocess.CompletedProcess([], 0, command)):
        install.stop_existing_worker(root, {})
        kill.assert_not_called()
`);
});

test('a terminated worker awaiting reaping does not block a forced upgrade', () => {
  checkBootstrap(`
with tempfile.TemporaryDirectory(prefix="worker space ") as tmp, patch("install.shutil.which", return_value=None):
    root = Path(tmp)
    worker = root / "worker.mjs"
    worker.write_text("console.log('ready'); setInterval(() => {}, 1000);")
    child = subprocess.Popen(["node",str(worker)],stdout=subprocess.PIPE)
    try:
        assert child.stdout.readline().strip() == b"ready"
        (root / "process.json").write_text(json.dumps({"pid": child.pid}))
        with patch("install.os.kill", wraps=os.kill) as kill:
            install.stop_existing_worker(root, {})
            assert child.wait(timeout=2) != 0
            assert all(call.args[1] != install.signal.SIGKILL for call in kill.call_args_list)
    finally:
        child.kill()
        child.wait()
`);
}, 40000);

test('CUDA wheels stay pinned to the requested variant across fallback mirrors', () => {
  checkBootstrap(`
with patch("install.subprocess.run", side_effect=[subprocess.CompletedProcess([], 1),subprocess.CompletedProcess([], 0)]) as pip:
    install.install_torch("python3", "cu128", "2.9.1")
    assert all(call.args[0][-1] == "torch==2.9.1+cu128" for call in pip.call_args_list)
with patch("install.subprocess.run", return_value=subprocess.CompletedProcess([], 0)) as pip:
    install.install_torch("python3", "cpu", "2.9.0")
    assert pip.call_args.args[0][-1] == "torch==2.9.0"
`);
});

test('repair leaves configuration and files intact on port changes or pending work', () => {
  const program = workerInstallScript(baseInput).split("<<'PY'\n")[1].split('\nPY\n')[0];
  checkBootstrap(`
import base64, gzip, hashlib, urllib.request, io
from unittest.mock import Mock
program = ${JSON.stringify(program)}
bundle = gzip.compress(json.dumps({"worker.mjs":base64.b64encode(b"new").decode()}).encode())
digest = hashlib.sha256(bundle).hexdigest()
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    config = root / "config.json"
    worker = root / "worker.mjs"
    worker.write_text("original")
    original = json.dumps({"port":19091})
    config.write_text(original)
    for port,active,queued,expected in [
        (19092,0,0,"WORKER_PORT_CHANGED"),(19091,1,0,"WORKER_BUSY"),
        (19091,0,2,"WORKER_BUSY"),(19091,0,0,None)]:
        health = json.dumps({"worker":"sim2real-local","activeJobs":active,"queuedJobs":queued}).encode()
        opener = Mock()
        opener.open.side_effect = lambda url,**kw: io.BytesIO(health if url.endswith("/healthz") else bundle)
        with patch("urllib.request.build_opener",return_value=opener), patch.object(sys,"argv",[
            "-",str(root),"https://platform.test/bundle",digest,"test",str(port),"starter-cpu","cpu","default"]):
            try:
                exec(program,{})
            except SystemExit as error:
                assert expected and expected in str(error), str(error)
                assert worker.read_text()=="original" and config.read_text()==original
            else:
                assert expected is None and worker.read_text()=="new"
`);
}, 40000);
