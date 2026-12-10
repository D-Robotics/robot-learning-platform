#!/usr/bin/env python3
"""Offline renderer for the robot-agnostic 3D viewer (robot packs).

Replays recorded ``qpos`` frames through forward kinematics, or shows the
model's own default/keyframe pose. It never steps the physics, never controls
a robot and never synthesizes motion: every rendered pose is either a recorded
``qpos`` row or the model's default state.

The server resolves every path from a validated robot pack; the browser never
supplies one. Contract (docs/robot-viewer.md):

  --model PATH          MJCF entry file of the robot pack.
  --output-dir PATH     empty scratch directory owned by the server.
  --ffmpeg PATH         ffmpeg executable that encodes still.jpg / video.mp4.
  --width/--height N    output resolution, even numbers.
  --max-frames N        frame cap; longer trajectories are uniformly strided
                        and the stride is reported, never hidden.
  --time-budget SECONDS wall-clock budget; exceeding it fails without output.
  --rate-hz HZ          assumed sample rate when the trajectory has no ``time``.
  --trajectory PATH     optional .npz: qpos [T, nq], optional time [T], camera.
  --camera NAME         optional model camera name.

Outputs ``<output-dir>/render.json`` (+ ``still.jpg``, ``video.mp4``) and one
JSON line on stdout. Exit 0 on success, 2 for a handled error (JSON on
stdout), anything else for a crash.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import zipfile
from pathlib import Path

os.environ.setdefault("MUJOCO_GL", "glfw" if sys.platform == "darwin" else "egl")
os.environ.setdefault("LP_NUM_THREADS", "2")

RENDERER_VERSION = 1
MAX_TRAJECTORY_BYTES = 64 * 1024 * 1024
MAX_ARCHIVE_MEMBERS_BYTES = 256 * 1024 * 1024
MAX_STILL_BYTES = 4 * 1024 * 1024
MAX_VIDEO_BYTES = 32 * 1024 * 1024
MAX_CAMERA_NAME = 64
MIN_FPS = 1.0
MAX_FPS = 60.0
STDERR_KEEP_BYTES = 65536

try:
    import mujoco
    import numpy as np
except Exception as exc:  # the server reports this as an unavailable renderer
    print(
        json.dumps(
            {
                "ok": False,
                "code": "dependency_missing",
                "message": "Python 环境缺少 mujoco 或 numpy。",
                "detail": repr(exc)[:500],
            }
        )
    )
    sys.exit(2)


class RenderError(Exception):
    """A handled failure: `code` maps to an honest UI state, never a substitute image."""

    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise RenderError("invalid_argument", "渲染参数无效。", detail=message)


def emit(payload):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def file_record(path):
    return {"name": Path(path).name, "sha256": sha256_file(path), "sizeBytes": Path(path).stat().st_size}


def build_parser():
    parser = _Parser(description="Render a robot-pack MuJoCo model offline; never runs or controls a robot.")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--ffmpeg", required=True)
    parser.add_argument("--width", type=int, required=True)
    parser.add_argument("--height", type=int, required=True)
    parser.add_argument("--max-frames", type=int, required=True)
    parser.add_argument("--time-budget", type=float, required=True)
    parser.add_argument("--rate-hz", type=float, required=True)
    parser.add_argument("--trajectory", type=Path)
    parser.add_argument("--camera")
    return parser


def check_args(args):
    for side in ("width", "height"):
        value = int(getattr(args, side))
        if value < 160 or value > 1280 or value % 2:
            raise RenderError("invalid_argument", "分辨率必须是 160 到 1280 之间的偶数。")
    if not 1 <= int(args.max_frames) <= 600:
        raise RenderError("invalid_argument", "帧数上限必须在 1 到 600 之间。")
    if not math.isfinite(args.time_budget) or not 1.0 <= args.time_budget <= 600.0:
        raise RenderError("invalid_argument", "时间预算必须在 1 到 600 秒之间。")
    if not math.isfinite(args.rate_hz) or not 0.1 <= args.rate_hz <= 1000.0:
        raise RenderError("invalid_argument", "假定采样率必须在 0.1 到 1000 Hz 之间。")
    if args.camera is not None and (
        not re.fullmatch(r"[A-Za-z0-9_.-]{1,%d}" % MAX_CAMERA_NAME, args.camera)
    ):
        raise RenderError("invalid_argument", "相机名称无效。")
    if not args.output_dir.is_dir():
        raise RenderError("invalid_argument", "输出目录不存在。")
    if not args.model.is_file():
        raise RenderError("model_not_found", "机型包声明的模型文件不存在。")
    if args.trajectory is not None and not args.trajectory.is_file():
        raise RenderError("trajectory_unreadable", "轨迹文件不存在。")
    if not os.access(args.ffmpeg, os.X_OK):
        raise RenderError("ffmpeg_missing", "ffmpeg 不可执行。")


def load_model(path):
    try:
        return mujoco.MjModel.from_xml_path(str(path))
    except Exception as exc:  # mujoco raises ValueError on bad MJCF
        raise RenderError("model_compile_failed", "机型包声明的 MuJoCo 模型无法编译。", detail=repr(exc)[:1000])


def _member_bytes(path):
    total = 0
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            total += info.file_size
            if total > MAX_ARCHIVE_MEMBERS_BYTES:
                raise RenderError("trajectory_too_large", "轨迹解压后超过大小上限。")
    return total


def _camera_text(value):
    if value is None:
        return None
    if isinstance(value, np.ndarray):
        if value.shape != ():
            raise RenderError("trajectory_contract", "camera 必须是单个字符串。")
        value = value.item()
    if isinstance(value, (bytes, np.bytes_)):
        try:
            value = bytes(value).decode("utf-8")
        except UnicodeDecodeError:
            raise RenderError("trajectory_contract", "camera 必须是 UTF-8 字符串。")
    if not isinstance(value, str):
        raise RenderError("trajectory_contract", "camera 必须是单个字符串。")
    value = value.strip()
    if not value or len(value) > MAX_CAMERA_NAME or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        raise RenderError("trajectory_contract", "camera 名称无效。")
    return value


def load_trajectory(path, model, rate_hz):
    if path.stat().st_size > MAX_TRAJECTORY_BYTES:
        raise RenderError("trajectory_too_large", "轨迹文件超过大小上限。")
    try:
        _member_bytes(path)
    except RenderError:
        raise
    except Exception as exc:
        raise RenderError("trajectory_unreadable", "轨迹文件不是可读取的 .npz。", detail=repr(exc)[:500])
    try:
        with np.load(path, allow_pickle=False) as archive:
            names = set(archive.files)
            if "qpos" not in names:
                raise RenderError("trajectory_contract", "轨迹缺少 qpos 数组。")
            qpos = archive["qpos"]
            time_values = archive["time"] if "time" in names else None
            camera = archive["camera"] if "camera" in names else None
    except RenderError:
        raise
    except Exception as exc:
        raise RenderError("trajectory_unreadable", "轨迹文件无法读取。", detail=repr(exc)[:500])
    if qpos.dtype.kind != "f":
        raise RenderError("trajectory_contract", "qpos 必须是 float32 或 float64。")
    if qpos.ndim != 2 or qpos.shape[1] != model.nq or qpos.shape[0] < 1:
        raise RenderError(
            "trajectory_contract",
            "qpos 形状必须是 [T, nq]。",
            detail={"shape": list(qpos.shape), "nq": int(model.nq)},
        )
    if qpos.nbytes > MAX_TRAJECTORY_BYTES:
        raise RenderError("trajectory_too_large", "轨迹解压后超过大小上限。")
    if not np.isfinite(qpos).all():
        raise RenderError("trajectory_contract", "qpos 含有非有限数值。")
    count = int(qpos.shape[0])
    if time_values is not None:
        if time_values.dtype.kind not in "fiu" or time_values.ndim != 1 or time_values.shape[0] != count:
            raise RenderError("trajectory_contract", "time 必须是长度为 T 的一维数值数组。")
        time_values = time_values.astype(np.float64)
        if not np.isfinite(time_values).all() or not (np.diff(time_values) > 0).all():
            raise RenderError("trajectory_contract", "时间戳必须有限且严格递增。")
    return {
        "qpos": np.ascontiguousarray(qpos, dtype=np.float64),
        "time": time_values,
        "camera": _camera_text(camera),
        "rate_hz": float(rate_hz),
    }


def plan_sampling(trajectory, max_frames):
    """Uniform stride so the output stays within the frame cap and 60 fps; reported, not hidden."""
    count = int(trajectory["qpos"].shape[0])
    time_values = trajectory["time"]
    if count == 1:
        return {"indices": [0], "stride": 1, "fps": None, "time_source": None, "assumed_rate_hz": None,
                "source_rate_hz": None, "source_duration_seconds": 0.0, "playback_speed": None}
    if time_values is not None:
        span = float(time_values[-1] - time_values[0])
        source_rate = (count - 1) / span
        time_source, assumed = "recorded", None
    else:
        source_rate = trajectory["rate_hz"]
        time_source, assumed = "assumed", trajectory["rate_hz"]
    stride = max(1, math.ceil(count / max_frames), math.ceil(source_rate / MAX_FPS))
    indices = list(range(0, count, stride))
    rendered = len(indices)
    if time_values is not None:
        source_span = float(time_values[indices[-1]] - time_values[indices[0]])
    else:
        source_span = (rendered - 1) * stride / source_rate
    ideal_fps = source_rate / stride
    fps = min(MAX_FPS, max(MIN_FPS, ideal_fps))
    return {
        "indices": indices,
        "stride": stride,
        "fps": fps,
        "time_source": time_source,
        "assumed_rate_hz": assumed,
        "source_rate_hz": source_rate,
        "source_duration_seconds": source_span,
        "playback_speed": fps / ideal_fps,
    }


def select_camera(model, requested):
    names = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_CAMERA, index) or "" for index in range(model.ncam)]
    if requested:
        if requested not in names:
            raise RenderError(
                "camera_not_found",
                "模型中没有这个相机。",
                detail={"requested": requested, "cameras": [name for name in names if name]},
            )
        return "model", requested, names
    if model.ncam == 1 and names[0]:
        return "model", names[0], names
    return "free", None, names


def tracking_body(model):
    """Body a free camera follows: the first free-jointed body, else the first root body."""
    for joint in range(model.njnt):
        if model.jnt_type[joint] == mujoco.mjtJoint.mjJNT_FREE:
            return int(model.jnt_bodyid[joint])
    return 1 if model.nbody > 1 else -1


def default_pose(model, data):
    mujoco.mj_resetData(model, data)
    if model.nkey > 0:
        mujoco.mj_resetDataKeyframe(model, data, 0)
        name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_KEY, 0)
        pose = {"source": "keyframe", "index": 0, "name": name}
    else:
        pose = {"source": "model-default", "index": None, "name": None}
    mujoco.mj_forward(model, data)
    return pose


def ffmpeg_version(executable):
    try:
        completed = subprocess.run(
            [executable, "-version"], capture_output=True, timeout=15, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    match = re.search(rb"ffmpeg version (\S+)", completed.stdout)
    return match.group(1).decode("ascii", "replace")[:32] if match else "unknown"


class FrameEncoder:
    """Streams raw RGB frames into ffmpeg; stderr is drained off-thread so a
    chatty encoder can never deadlock the frame pipe."""

    def __init__(self, command):
        self._errors = []
        self._kept = 0
        try:
            self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        except OSError as exc:
            raise RenderError("encode_failed", "无法启动 ffmpeg。", detail=repr(exc)[:500])
        self._thread = threading.Thread(target=self._drain, daemon=True)
        self._thread.start()

    def _drain(self):
        for chunk in iter(lambda: self.process.stderr.read(4096), b""):
            room = STDERR_KEEP_BYTES - self._kept
            if room > 0:
                self._errors.append(chunk[:room])
                self._kept += min(len(chunk), room)

    def write(self, frame):
        try:
            self.process.stdin.write(frame.tobytes())
            self.process.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise RenderError("encode_failed", "编码器提前退出。", detail=self.error_tail(exc))

    def error_tail(self, exc=None):
        text = b"".join(self._errors).decode("utf-8", "replace")[-1000:]
        return {"encoder": text, "error": repr(exc)[:300] if exc else None}

    def finish(self, timeout=120):
        try:
            self.process.stdin.close()
            code = self.process.wait(timeout=timeout)
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self.abort()
            raise RenderError("encode_failed", "编码器没有正常结束。", detail=self.error_tail(exc))
        self._thread.join(timeout=5)
        if code != 0:
            raise RenderError("encode_failed", "ffmpeg 编码失败。", detail=self.error_tail())

    def abort(self):
        if self.process.poll() is None:
            self.process.kill()
            try:
                self.process.wait(timeout=5)
            except subprocess.SubprocessError:
                pass
        for stream in (self.process.stdin, self.process.stderr):
            try:
                stream.close()
            except (OSError, ValueError):
                pass


def encode_still(executable, frame, width, height, target):
    command = [
        executable, "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", "%dx%d" % (width, height), "-i", "pipe:0", "-frames:v", "1",
        "-q:v", "3", "-y", str(target),
    ]
    try:
        completed = subprocess.run(command, input=frame.tobytes(), capture_output=True, timeout=120, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise RenderError("encode_failed", "无法编码静帧。", detail=repr(exc)[:500])
    if completed.returncode != 0:
        raise RenderError("encode_failed", "ffmpeg 无法编码静帧。", detail=completed.stderr.decode("utf-8", "replace")[-1000:])


def run(args, started):
    check_args(args)
    budget_seconds = float(args.time_budget)

    def check_budget():
        if time.monotonic() - started > args.time_budget:
            raise RenderError("time_budget_exceeded", "渲染超出时间预算；未输出任何画面。")

    model = load_model(args.model)
    data = mujoco.MjData(model)
    width, height = int(args.width), int(args.height)
    model.vis.global_.offwidth = max(int(model.vis.global_.offwidth), width)
    model.vis.global_.offheight = max(int(model.vis.global_.offheight), height)
    trajectory = load_trajectory(args.trajectory, model, args.rate_hz) if args.trajectory else None
    plan = plan_sampling(trajectory, int(args.max_frames)) if trajectory else None
    kind, camera_name, camera_names = select_camera(model, args.camera or (trajectory["camera"] if trajectory else None))
    keyframes = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_KEY, index) for index in range(model.nkey)]
    track = tracking_body(model) if kind == "free" else -1
    camera = mujoco.MjvCamera()
    mujoco.mjv_defaultCamera(camera)
    camera.lookat[:] = model.stat.center
    camera.distance = float(min(20.0, max(0.5, 2.2 * float(model.stat.extent))))
    camera.azimuth = float(model.vis.global_.azimuth)
    camera.elevation = float(model.vis.global_.elevation)
    check_budget()
    try:
        renderer = mujoco.Renderer(model, height=height, width=width)
    except Exception as exc:
        raise RenderError("gl_unavailable", "无法创建离屏渲染上下文。", detail=repr(exc)[:500])
    encoder = None
    try:
        if trajectory:
            pose = {"source": "trajectory", "index": None, "name": None}
            frames = [trajectory["qpos"][index] for index in plan["indices"]]
        else:
            pose = default_pose(model, data)
            frames = [data.qpos.copy()]
        if plan and plan["fps"] is not None and len(frames) >= 2:
            video_target = args.output_dir / "video.mp4"
            encoder = FrameEncoder([
                args.ffmpeg, "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                "-s", "%dx%d" % (width, height), "-r", "%.6f" % plan["fps"], "-i", "pipe:0",
                "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-threads", "2",
                "-y", str(video_target),
            ])
        first = None
        for frame in frames:
            check_budget()
            data.qpos[:] = frame
            mujoco.mj_forward(model, data)
            if track >= 0:
                camera.lookat[:] = data.xpos[track]
            renderer.update_scene(data, camera=camera_name if camera_name else camera)
            # Visible poses without software shadow maps or reflections: the
            # platform's replay renderer may run on a shared software GL stack.
            renderer.scene.flags[mujoco.mjtRndFlag.mjRND_SHADOW] = 0
            renderer.scene.flags[mujoco.mjtRndFlag.mjRND_REFLECTION] = 0
            pixels = renderer.render()
            if first is None:
                first = pixels.copy()
            if encoder is not None:
                encoder.write(pixels)
        still_target = args.output_dir / "still.jpg"
        encode_still(args.ffmpeg, first, width, height, still_target)
        if encoder is not None:
            encoder.finish()
        still = file_record(still_target)
        if still["sizeBytes"] > MAX_STILL_BYTES:
            raise RenderError("output_too_large", "静帧超过大小上限。")
        video = None
        if encoder is not None:
            video = file_record(video_target)
            if video["sizeBytes"] > MAX_VIDEO_BYTES:
                raise RenderError("output_too_large", "视频超过大小上限。")
    finally:
        if encoder is not None:
            encoder.abort()
        renderer.close()
    rendered = len(frames)
    fps = plan["fps"] if plan and encoder is not None else None
    receipt = {
        "ok": True,
        "rendererVersion": RENDERER_VERSION,
        "source": "recorded-simulation-qpos" if trajectory else "model-default-pose",
        "physicalRobot": False,
        "simulationStepped": False,
        "renderer": {
            "python": "%d.%d.%d" % sys.version_info[:3],
            "mujoco": getattr(mujoco, "__version__", "unknown"),
            "ffmpeg": ffmpeg_version(args.ffmpeg),
        },
        "model": {
            "nq": int(model.nq), "nv": int(model.nv), "nu": int(model.nu), "nbody": int(model.nbody),
            "cameras": [name for name in camera_names if name], "keyframes": [name for name in keyframes if name],
        },
        "pose": pose,
        "trajectory": None if not trajectory else {
            "frames": int(trajectory["qpos"].shape[0]),
            "renderedFrames": rendered,
            "stride": plan["stride"],
            "timeSource": plan["time_source"],
            "assumedRateHz": plan["assumed_rate_hz"],
            "sourceRateHz": plan["source_rate_hz"],
            "sourceDurationSeconds": plan["source_duration_seconds"],
            "fps": fps,
            "durationSeconds": (rendered / fps) if fps else None,
            "playbackSpeed": (fps / (plan["source_rate_hz"] / plan["stride"])) if fps else None,
        },
        "camera": {
            "kind": kind, "name": camera_name,
            "trackedBody": mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY, track) if track >= 0 else None,
            "distance": float(camera.distance), "azimuth": float(camera.azimuth), "elevation": float(camera.elevation),
        },
        "render": {
            "width": width, "height": height, "frameCount": rendered if encoder is not None else 1,
            "shadows": False, "reflections": False,
            "wallTimeMs": int((time.monotonic() - started) * 1000),
            "timeBudgetSeconds": budget_seconds,
        },
        "files": {"still": still, "video": video},
    }
    (args.output_dir / "render.json").write_text(json.dumps(receipt, ensure_ascii=True, indent=2), encoding="utf-8")
    return receipt


def main(argv=None):
    started = time.monotonic()
    try:
        receipt = run(build_parser().parse_args(argv), started)
    except RenderError as error:
        emit({"ok": False, "code": error.code, "message": error.message, "detail": error.detail})
        return 2
    emit(receipt)
    return 0


if __name__ == "__main__":
    sys.exit(main())
