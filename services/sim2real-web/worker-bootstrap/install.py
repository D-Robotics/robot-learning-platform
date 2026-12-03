"""Install a private, source-bound training Worker using an existing Studio SSH session."""
import base64
import fcntl
import json
import hashlib
import io
import platform
import re
import tarfile
import shlex
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

MARKER = "RDK_WORKER_DEPLOYMENT="


def atomic_json(file, value):
    temporary = file.with_suffix(".tmp")
    with temporary.open("w") as stream:
        os.chmod(temporary, 0o600)
        json.dump(value, stream)
    os.replace(temporary, file)


def read_health(port, token):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/healthz", headers={"Authorization": "Bearer " + token}
    )
    # Bypass HTTP(S)_PROXY for loopback health checks so proxied cloud GPUs never hijack 127.0.0.1.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=3) as response:
        body = response.read(32769)
        if len(body) > 32768:
            raise ValueError("health-too-large")
        return json.loads(body)


def provision_node(root):
    existing = shutil.which("node")
    if existing:
        major = int(subprocess.check_output(
            [existing, "-p", "process.versions.node.split('.')[0]"], text=True, timeout=5).strip())
        if major in (22, 24) or major >= 26:
            return existing
    targets = {
        "x86_64": ("x64", "472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6"),
        "aarch64": ("arm64", "f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0"),
    }
    if platform.system() != "Linux" or platform.machine() not in targets:
        raise ValueError("NODE_RUNTIME_UNSUPPORTED")
    arch, expected = targets[platform.machine()]
    folder = "node-v24.15.0-linux-" + arch
    node_urls = (
        "https://nodejs.org/dist/v24.15.0/" + folder + ".tar.xz",
        "https://npmmirror.com/mirrors/node/v24.15.0/" + folder + ".tar.xz",
    )
    data = None
    last_exc = None
    for url in node_urls:
        try:
            with urllib.request.urlopen(url, timeout=90) as response:
                candidate = response.read(100_000_001)
            if len(candidate) <= 100_000_000 and hashlib.sha256(candidate).hexdigest() == expected:
                data = candidate
                break
            last_exc = ValueError("NODE_RUNTIME_DIGEST_MISMATCH")
        except Exception as exc:
            last_exc = exc
    if data is None:
        if isinstance(last_exc, ValueError):
            raise last_exc
        raise ValueError("NODE_RUNTIME_DOWNLOAD_FAILED") from last_exc
    destination = root / "node"
    destination.mkdir(exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:xz") as archive:
        for name in ("bin/node", "LICENSE"):
            member = archive.getmember(folder + "/" + name)
            if not member.isfile():
                raise ValueError("NODE_RUNTIME_INVALID_ARCHIVE")
            target = destination / name
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(archive.extractfile(member).read())
    (destination / "bin/node").chmod(0o700)
    return str(destination / "bin/node")


PIP_MIRRORS = {
    "tuna": "https://pypi.tuna.tsinghua.edu.cn/simple",
    "aliyun": "https://mirrors.aliyun.com/pypi/simple",
}


def pip_mirror_candidates(mirror="default"):
    """Return ordered pip index arguments; default auto-falls back to CN mirrors on network failure."""
    normalized = str(mirror or "default").strip().lower()
    if normalized in PIP_MIRRORS:
        return (["-i", PIP_MIRRORS[normalized]],)
    return ([], ["-i", PIP_MIRRORS["aliyun"]], ["-i", PIP_MIRRORS["tuna"]])


def run_pip_install(python, packages, mirror="default", extra_args=None, timeout=1800, check=True):
    extra = list(extra_args or [])
    candidates = pip_mirror_candidates(mirror)
    last_error = None
    for mirror_args in candidates:
        cmd = [
            str(python), "-m", "pip", "install",
            "--disable-pip-version-check", "--retries", "3", "--timeout", "60",
            *mirror_args, *extra, *packages,
        ]
        proc = subprocess.run(cmd, check=False, timeout=timeout)
        if proc.returncode == 0:
            return True
        last_error = subprocess.CalledProcessError(proc.returncode, cmd)
    if check and last_error is not None:
        raise last_error
    return False


def detect_torch_index_url(cuda_mode):
    mode = str(cuda_mode or "cpu").strip().lower()
    if mode == "cpu":
        return "https://download.pytorch.org/whl/cpu"
    if mode in ("cu126", "cu128", "cu130"):
        return f"https://download.pytorch.org/whl/{mode}"
    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return "https://download.pytorch.org/whl/cpu"
    try:
        out = subprocess.check_output([nvidia_smi], text=True, timeout=8, stderr=subprocess.DEVNULL)
        match = re.search(r"CUDA Version:\s*(\d+)\.(\d+)", out)
        if match:
            major, minor = int(match.group(1)), int(match.group(2))
            if (major, minor) >= (12, 8):
                return "https://download.pytorch.org/whl/cu128"
            return "https://download.pytorch.org/whl/cu126"
        return "https://download.pytorch.org/whl/cu128"
    except Exception:
        return "https://download.pytorch.org/whl/cu128"


def detect_mujoco_gl(python, has_cuda):
    """Probe actual offscreen MuJoCo rendering backend (many cloud GPU containers lack libegl1)."""
    probe = (
        "import mujoco; "
        "m = mujoco.MjModel.from_xml_string('<mujoco><worldbody><geom type=\"box\" size=\"0.1 0.1 0.1\"/></worldbody></mujoco>'); "
        "r = mujoco.Renderer(m, 32, 32); r.close(); print('GL_OK')"
    )
    order = ("egl", "osmesa") if has_cuda else ("osmesa", "egl")
    for backend in order:
        env = {**os.environ, "MUJOCO_GL": backend}
        try:
            proc = subprocess.run(
                [str(python), "-c", probe],
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode == 0 and "GL_OK" in (proc.stdout or ""):
                return backend
        except Exception:
            pass
    return "osmesa"


def resolve_originman_bundle_dir(configured):
    candidates = []
    if isinstance(configured, str) and configured.strip():
        candidates.append(configured.strip())
    env_bundle = os.environ.get("RDK_ORIGINMAN_DANCE_BUNDLE_DIR", "").strip()
    if env_bundle:
        candidates.append(env_bundle)
    candidates.extend([
        str(Path.home() / "originman-dance-bundle"),
        str(Path.home() / "rdk-sim2real" / "originman-bundle"),
        "/opt/originman-dance-bundle",
        "/root/originman-dance-bundle",
    ])
    for item in candidates:
        candidate = Path(item)
        if (
            candidate.is_absolute()
            and not candidate.is_symlink()
            and (candidate / "model" / "scene.xml").is_file()
            and (candidate / "model" / "model-manifest.json").is_file()
        ):
            return str(candidate)
    return None


def probe_cuda(python):
    try:
        raw = subprocess.check_output(
            [
                str(python),
                "-c",
                "import json, torch; ok = bool(torch.cuda.is_available()); "
                "print(json.dumps({'cuda': ok, 'gpuName': torch.cuda.get_device_name(0) if ok else None}))",
            ],
            text=True,
            timeout=20,
        ).strip()
        parsed = json.loads(raw.splitlines()[-1])
        return bool(parsed.get("cuda")), parsed.get("gpuName")
    except Exception:
        return False, None


def install_dependencies(root, profile="starter-cpu", cuda_mode="cpu", mirror="default"):
    python = root / "venv/bin/python"
    if not python.exists():
        try:
            subprocess.run([sys.executable, "-m", "venv", str(root / "venv")], check=True, timeout=90)
        except subprocess.CalledProcessError as exc:
            raise ValueError("VENV_CREATE_FAILED") from exc
    torch_index = detect_torch_index_url(cuda_mode)
    if profile == "originman-gpu":
        try:
            subprocess.run(
                [str(python), "-m", "pip", "install", "--disable-pip-version-check",
                 "--retries", "3", "--timeout", "60",
                 "--only-binary=:all:", "--index-url", torch_index, "torch==2.9.1"],
                check=True, timeout=2400,
            )
        except subprocess.CalledProcessError as exc:
            raise ValueError("PIP_TORCH_FAILED") from exc
        try:
            run_pip_install(
                python,
                ["numpy==2.0.2", "scipy==1.13.1", "mujoco==3.3.7",
                 "gymnasium==0.29.1", "stable-baselines3==2.7.1",
                 "onnx==1.19.1", "onnxscript==0.7.2"],
                mirror=mirror,
                extra_args=["--only-binary=:all:"],
                timeout=1800,
                check=True,
            )
        except subprocess.CalledProcessError as exc:
            raise ValueError("PIP_DEPS_FAILED") from exc
        # Optional replay / ONNX runtime helpers (best-effort; never fail installation).
        run_pip_install(
            python,
            ["onnxruntime", "imageio", "imageio-ffmpeg"],
            mirror=mirror,
            timeout=900,
            check=False,
        )
        return python
    try:
        subprocess.run(
            [str(python), "-m", "pip", "install", "--disable-pip-version-check",
             "--retries", "3", "--timeout", "60",
             "--only-binary=:all:", "--index-url", torch_index,
             "torch==2.9.0"], check=True, timeout=1800
        )
    except subprocess.CalledProcessError as exc:
        raise ValueError("PIP_TORCH_FAILED") from exc
    try:
        run_pip_install(
            python,
            ["numpy==2.0.2", "onnx==1.19.1", "onnxscript==0.7.2"],
            mirror=mirror,
            extra_args=["--only-binary=:all:"],
            timeout=900,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        raise ValueError("PIP_DEPS_FAILED") from exc
    return python


def install(root, config):
    os.umask(0o077)
    lock = (root / "install.lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    state = root / "state.json"
    if state.exists():
        previous = json.loads(state.read_text())
        if previous.get("state") in ("ready", "failed"):
            return
    profile = str(config.get("profile") or "starter-cpu").strip().lower()
    if profile not in ("starter-cpu", "originman-gpu"):
        profile = "starter-cpu"
    cuda_mode = str(config.get("cuda") or ("auto" if profile == "originman-gpu" else "cpu")).strip().lower()
    mirror = str(config.get("mirror") or "default").strip().lower()
    atomic_json(state, {"state": "installing", "profile": profile})
    try:
        if not shutil.which("openssl"):
            raise ValueError("OPENSSL_REQUIRED")
        node = provision_node(root)
        try:
            with socket.socket() as probe:
                probe.bind((config.get("host", "127.0.0.1"), config["port"]))
        except OSError as exc:
            raise ValueError("PORT_IN_USE") from exc
        python = install_dependencies(root, profile=profile, cuda_mode=cuda_mode, mirror=mirror)
        try:
            if profile == "originman-gpu":
                subprocess.run(
                    [str(python), "-c", "import torch,numpy,scipy,mujoco,gymnasium,stable_baselines3,onnx,onnxscript"],
                    check=True, timeout=45,
                )
            else:
                subprocess.run([str(python), "-c", "import torch,numpy,onnx,onnxscript"], check=True, timeout=30)
        except subprocess.CalledProcessError as exc:
            raise ValueError("IMPORT_VERIFY_FAILED") from exc
        has_cuda, gpu_name = probe_cuda(python)
        detected_device = "cuda" if has_cuda else "cpu"
        mujoco_gl = detect_mujoco_gl(python, has_cuda) if profile == "originman-gpu" else None
        engines_map = {
            "starter-ppo": {"executable": str(python), "args": [str(root / "engines/starter-ppo/runner.py")]}
        }
        bundle_dir = None
        if profile == "originman-gpu":
            engines_map["originman-dance-ppo"] = {
                "executable": str(python),
                "args": [str(root / "engines/originman-dance-ppo/adapter.py")],
            }
            engines_map["originman-reference-ppo"] = {
                "executable": str(python),
                "args": [str(root / "engines/originman-reference-ppo/adapter.py")],
            }
            bundle_dir = resolve_originman_bundle_dir(config.get("bundleDir"))
        token = secrets.token_urlsafe(48)
        atomic_json(root / "worker-secret.json", {"token": token})
        env = {**{key: value for key, value in os.environ.items() if key in ("PATH", "HOME", "LANG", "TMPDIR", "LD_LIBRARY_PATH")},
               "RDK_SIM2REAL_LOCAL_WORKER_HOST": config.get("host", "127.0.0.1"),
               "RDK_SIM2REAL_LOCAL_WORKER_PORT": str(config["port"]),
               "RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR": str(root / "jobs"),
               "RDK_SIM2REAL_LOCAL_RUNNER_TOKEN": token,
               "RDK_SIM2REAL_TRAIN_EXECUTABLE": str(python),
               "RDK_SIM2REAL_TRAIN_ARGS_JSON": json.dumps([str(root / "engines/starter-ppo/runner.py")]),
               "RDK_SIM2REAL_TRAIN_ENGINES_JSON": json.dumps(engines_map),
               "RDK_STARTER_ENGINE_DEVICE": "auto" if profile == "originman-gpu" else "cpu"}
        if profile == "originman-gpu":
            env["RDK_ORIGINMAN_DANCE_DEVICE"] = "auto"
            env["MUJOCO_GL"] = mujoco_gl or "osmesa"
            if bundle_dir:
                env["RDK_ORIGINMAN_DANCE_BUNDLE_DIR"] = bundle_dir
        unit = "rdk-learning-worker-" + config["id"][:24] + ".service"
        manager = shutil.which("systemctl")
        supervised = bool(manager and subprocess.run(
            [manager, "--user", "show-environment"], stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=5).returncode == 0)
        process = None
        if supervised:
            environment = root / "worker.env"
            environment.write_text("\n".join(key + "=" + json.dumps(value)
                for key, value in env.items() if key.startswith("RDK_") or key == "MUJOCO_GL") + "\n")
            unit_directory = Path.home() / ".config/systemd/user"
            unit_directory.mkdir(parents=True, exist_ok=True)
            definition = ("[Unit]\nDescription=RDK learning training Worker\n"
                "[Service]\nType=simple\nWorkingDirectory=" + shlex.quote(str(root)) +
                "\nEnvironmentFile=" + shlex.quote(str(environment)) +
                "\nExecStart=" + shlex.quote(node) + " " + shlex.quote(str(root / "worker.mjs")) +
                "\nRestart=on-failure\nRestartSec=3\n[Install]\nWantedBy=default.target\n")
            (unit_directory / unit).write_text(definition)
            subprocess.run([manager, "--user", "daemon-reload"], check=True, timeout=15)
            subprocess.run([manager, "--user", "enable", "--now", unit], check=True, timeout=30)
        else:
            log = (root / "worker.log").open("ab")
            process = subprocess.Popen([node, str(root / "worker.mjs")], cwd=root, env=env,
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                       start_new_session=True)
        atomic_json(root / "process.json", {"pid": process.pid if process else None, "service": unit if supervised else None})
        for _ in range(60):
            if process is not None and process.poll() is not None:
                raise ValueError("WORKER_START_FAILED")
            try:
                health = read_health(config["port"], token)
                if health.get("ok") is True and health.get("configured") is True:
                    ready_state = {
                        "state": "ready",
                        "profile": profile,
                        "engine": "originman-reference-ppo" if profile == "originman-gpu" else "starter-ppo",
                        "engines": list(engines_map.keys()),
                        "device": detected_device,
                        "supervision": "user-service" if supervised else "process",
                    }
                    if gpu_name:
                        ready_state["gpuName"] = gpu_name
                    if profile == "originman-gpu":
                        ready_state["bundleReady"] = bool(bundle_dir)
                        if mujoco_gl:
                            ready_state["mujocoGl"] = mujoco_gl
                        if bundle_dir:
                            ready_state["bundleDir"] = bundle_dir
                    atomic_json(state, ready_state)
                    return
            except (OSError, ValueError):
                pass
            time.sleep(0.5)
        # Only the process created by this attempt may be stopped.
        if process is not None:
            process.terminate()
            process.wait(timeout=10)
        else:
            subprocess.run([manager, "--user", "stop", unit], check=True, timeout=30)
        raise ValueError("WORKER_HEALTH_TIMEOUT")
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) else type(error).__name__
        atomic_json(state, {"state": "failed", "code": code[:100]})


def status(root, config):
    state = root / "state.json"
    result = json.loads(state.read_text()) if state.exists() else {"state": "starting"}
    if result["state"] == "ready":
        try:
            token = json.loads((root / "worker-secret.json").read_text())["token"]
            health = read_health(config["port"], token)
            if health.get("ok") is not True or health.get("configured") is not True:
                raise ValueError("WORKER_NOT_READY")
            sealed = subprocess.check_output(
                ["openssl", "pkeyutl", "-encrypt", "-pubin", "-inkey", str(root / "public.pem"),
                 "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256"],
                input=token.encode(), timeout=5
            )
            result["sealedToken"] = base64.b64encode(sealed).decode()
        except Exception:
            result = {"state": "offline", "code": "WORKER_UNREACHABLE"}
    print(MARKER + json.dumps(result))


if __name__ == "__main__":
    directory = Path(__file__).resolve().parent
    configuration = json.loads((directory / "config.json").read_text())
    if sys.argv[1:] == ["install"]:
        install(directory, configuration)
    elif sys.argv[1:] == ["status"]:
        status(directory, configuration)
    else:
        raise SystemExit("invalid action")
