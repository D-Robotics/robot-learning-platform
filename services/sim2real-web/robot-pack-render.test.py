#!/usr/bin/env python3
"""Contract tests for the robot-pack offline renderer.

Runs the real ``robot-pack-render.py`` as a subprocess against a small MJCF
fixture and SAMPLE trajectories written to a temporary directory. They need
``mujoco``, ``numpy``, ffmpeg and a working offscreen GL context. When any of
them is missing the suite reports SKIP and never counts it as PASS.

What these tests protect:
- a recorded ``qpos`` trajectory becomes a video whose frame count, fps and
  stride are reported, and the rendered frames really differ (motion comes
  from the recording, nothing else);
- a model without a trajectory yields exactly one still at its keyframe pose,
  labelled as a default pose, and no video;
- contract violations (wrong ``nq``, integer dtype, NaN, non-monotonic time,
  unknown camera, oversized file) are refused with exit code 2 and no output;
- the wall-clock budget is honoured.

Usage: python3 services/sim2real-web/robot-pack-render.test.py
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

os.environ.setdefault("MUJOCO_GL", "glfw" if sys.platform == "darwin" else "egl")

HERE = os.path.dirname(os.path.abspath(__file__))
RENDERER = os.path.join(HERE, "robot-pack-render.py")
PYTHON = os.environ.get("RDK_ROBOT_PACK_PYTHON") or sys.executable

FIXTURE_XML = """<mujoco model="viewer fixture">
  <compiler angle="radian" autolimits="true"/>
  <visual><global offwidth="320" offheight="240"/></visual>
  <worldbody>
    <light pos="0 0 3" dir="0 0 -1" directional="true"/>
    <geom name="floor" type="plane" size="2 2 0.05" rgba=".3 .4 .5 1"/>
    <body name="base" pos="0 0 0.3">
      <joint name="swing" type="hinge" axis="0 1 0" range="-1.5 1.5"/>
      <geom name="arm" fromto="0 0 0 0.5 0 0" type="capsule" size="0.04" rgba=".9 .4 .1 1"/>
    </body>
    <camera name="track" pos="1.2 -1.2 0.9" xyaxes="0.7 0.7 0 -0.3 0.3 0.9"/>
  </worldbody>
  <keyframe><key name="home" qpos="0.2"/></keyframe>
</mujoco>
"""

_PROBLEM = None
try:
    import mujoco
    import numpy as np
except Exception as exc:  # reported as SKIP, never as PASS
    _PROBLEM = "python mujoco/numpy unavailable (%s)" % exc
else:
    FFMPEG = os.environ.get("RDK_SIM2REAL_FFMPEG_PATH") or shutil.which("ffmpeg")
    if not FFMPEG:
        _PROBLEM = "ffmpeg unavailable"
    else:

        def _gl_available():
            try:
                model = mujoco.MjModel.from_xml_string(FIXTURE_XML)
                renderer = mujoco.Renderer(model, height=64, width=64)
                renderer.close()
                return True
            except Exception:
                return False


        if not _gl_available():
            _PROBLEM = "no offscreen GL context"

if __name__ == "__main__":
    if _PROBLEM:
        print("[robot-pack-render.test] SKIP %s" % _PROBLEM)
        sys.exit(0)
elif _PROBLEM:
    raise unittest.SkipTest(_PROBLEM)


def sample_trajectory(path, frames, rate, with_time=True, with_camera=None, dtype="f8", columns=1):
    """SAMPLE data: a sinusoidal swing around the keyframe. Never a recording."""
    time_values = np.arange(frames) / rate
    column = (0.2 + 0.6 * np.sin(2 * np.pi * time_values)).astype(dtype).reshape(frames, 1)
    qpos = np.tile(column, (1, columns))
    payload = {"qpos": qpos, "label": np.array("SAMPLE sinusoidal swing - test data only")}
    if with_time:
        payload["time"] = time_values
    if with_camera is not None:
        payload["camera"] = np.array(with_camera)
    np.savez(path, **payload)
    return path


class RobotPackRenderTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="rdk-robot-pack-render-")
        self.model = os.path.join(self.root, "scene.xml")
        with open(self.model, "w", encoding="utf-8") as handle:
            handle.write(FIXTURE_XML)
        self.output = os.path.join(self.root, "out")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def render(self, *extra, width=320, height=240, budget=60, max_frames=600, rate=50):
        os.makedirs(self.output, exist_ok=True)
        command = [
            PYTHON, RENDERER,
            "--model", self.model,
            "--output-dir", self.output,
            "--ffmpeg", FFMPEG,
            "--width", str(width), "--height", str(height),
            "--max-frames", str(max_frames),
            "--time-budget", str(budget),
            "--rate-hz", str(rate),
            *extra,
        ]
        completed = subprocess.run(command, capture_output=True, text=True, timeout=180)
        lines = [line for line in completed.stdout.splitlines() if line.strip()]
        try:
            receipt = json.loads(lines[-1]) if lines else None
        except json.JSONDecodeError:
            receipt = None
        return completed.returncode, receipt, completed

    def outputs(self):
        return sorted(name for name in os.listdir(self.output) if name != "no-plugins") if os.path.isdir(self.output) else []

    def trajectory(self, name="swing.npz", **kwargs):
        return sample_trajectory(os.path.join(self.root, name), **kwargs)

    def gray_frames(self, video, indices):
        """Raw gray frames decoded with ffmpeg, to compare what a viewer would see."""
        selection = "+".join("eq(n,%d)" % index for index in indices)
        completed = subprocess.run(
            [FFMPEG, "-v", "error", "-i", video, "-vf", "select='%s'" % selection,
             "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
            capture_output=True, timeout=120, check=True,
        )
        size = 320 * 240
        frames = [completed.stdout[offset:offset + size] for offset in range(0, len(completed.stdout), size)]
        self.assertEqual(len(frames), len(indices))
        return frames

    def test_default_pose_renders_one_still_and_no_video(self):
        code, receipt, completed = self.render()
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertTrue(receipt["ok"])
        self.assertEqual(receipt["source"], "model-default-pose")
        self.assertFalse(receipt["physicalRobot"])
        self.assertFalse(receipt["simulationStepped"])
        self.assertEqual(receipt["pose"], {"source": "keyframe", "index": 0, "name": "home"})
        self.assertEqual(receipt["trajectory"], None)
        self.assertEqual(receipt["files"]["video"], None)
        self.assertEqual((receipt["render"]["width"], receipt["render"]["height"], receipt["render"]["frameCount"]), (320, 240, 1))
        self.assertEqual(receipt["model"]["nq"], 1)
        self.assertEqual(receipt["model"]["keyframes"], ["home"])
        still = os.path.join(self.output, "still.jpg")
        with open(still, "rb") as handle:
            self.assertEqual(handle.read(3), b"\xff\xd8\xff")
        self.assertEqual(receipt["files"]["still"]["sizeBytes"], os.path.getsize(still))
        with open(os.path.join(self.output, "render.json"), encoding="utf-8") as handle:
            self.assertEqual(json.load(handle), receipt)
        self.assertNotIn("video.mp4", self.outputs())

    def test_trajectory_becomes_a_video_with_reported_timing_and_real_motion(self):
        self.trajectory(frames=100, rate=50)
        code, receipt, completed = self.render("--trajectory", os.path.join(self.root, "swing.npz"))
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertEqual(receipt["source"], "recorded-simulation-qpos")
        self.assertEqual(receipt["trajectory"]["timeSource"], "recorded")
        self.assertEqual(receipt["trajectory"]["frames"], 100)
        self.assertEqual(receipt["trajectory"]["renderedFrames"], 100)
        self.assertEqual(receipt["trajectory"]["stride"], 1)
        self.assertAlmostEqual(receipt["trajectory"]["fps"], 50.0)
        self.assertAlmostEqual(receipt["trajectory"]["sourceDurationSeconds"], 1.98)
        self.assertAlmostEqual(receipt["trajectory"]["durationSeconds"], 2.0)
        self.assertAlmostEqual(receipt["trajectory"]["playbackSpeed"], 1.0)
        self.assertEqual(receipt["render"]["frameCount"], 100)
        video = os.path.join(self.output, "video.mp4")
        with open(video, "rb") as handle:
            header = handle.read(12)
        self.assertEqual(header[4:8], b"ftyp")
        self.assertEqual(receipt["files"]["video"]["sizeBytes"], os.path.getsize(video))
        # Frames 0 and 25 are a quarter period apart: the arm must be in a different pose.
        first, quarter = self.gray_frames(video, [0, 25])
        self.assertNotEqual(first, quarter)

    def test_long_trajectory_is_uniformly_strided_and_reported(self):
        self.trajectory(frames=1000, rate=50)
        code, receipt, completed = self.render("--trajectory", os.path.join(self.root, "swing.npz"), max_frames=300)
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertEqual(receipt["trajectory"]["frames"], 1000)
        self.assertEqual(receipt["trajectory"]["renderedFrames"], 250)
        self.assertEqual(receipt["trajectory"]["stride"], 4)
        self.assertAlmostEqual(receipt["trajectory"]["fps"], 12.5)
        self.assertAlmostEqual(receipt["trajectory"]["sourceDurationSeconds"], 19.92)
        self.assertEqual(receipt["render"]["frameCount"], 250)

    def test_missing_timestamps_are_labelled_as_an_assumed_rate(self):
        self.trajectory(frames=50, rate=50, with_time=False)
        code, receipt, completed = self.render("--trajectory", os.path.join(self.root, "swing.npz"), rate=25)
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertEqual(receipt["trajectory"]["timeSource"], "assumed")
        self.assertEqual(receipt["trajectory"]["assumedRateHz"], 25)
        self.assertAlmostEqual(receipt["trajectory"]["fps"], 25.0)
        self.assertAlmostEqual(receipt["trajectory"]["durationSeconds"], 2.0)

    def test_single_frame_trajectory_is_a_still_not_a_video(self):
        self.trajectory(frames=1, rate=50)
        code, receipt, completed = self.render("--trajectory", os.path.join(self.root, "swing.npz"))
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertEqual(receipt["pose"]["source"], "trajectory")
        self.assertEqual(receipt["trajectory"]["frames"], 1)
        self.assertIsNone(receipt["trajectory"]["fps"])
        self.assertIsNone(receipt["files"]["video"])
        self.assertNotIn("video.mp4", self.outputs())

    def test_camera_selection(self):
        code, receipt, completed = self.render("--camera", "track")
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertEqual(receipt["camera"]["kind"], "model")
        self.assertEqual(receipt["camera"]["name"], "track")
        self.assertEqual(receipt["camera"]["trackedBody"], None)
        code, receipt, _ = self.render()
        self.assertEqual(code, 0)
        # A model with exactly one camera uses it; otherwise the free camera follows the first body.
        self.assertEqual(receipt["camera"]["kind"], "model")
        self.assertEqual(receipt["camera"]["trackedBody"], None)

    def test_trajectory_camera_name_is_honoured(self):
        self.trajectory(frames=10, rate=50, with_camera="track")
        code, receipt, completed = self.render("--trajectory", os.path.join(self.root, "swing.npz"))
        self.assertEqual(code, 0, completed.stderr[-800:])
        self.assertEqual(receipt["camera"]["name"], "track")

    def assert_refused(self, code, receipt, expected, completed):
        self.assertEqual(code, 2, completed.stdout + completed.stderr)
        self.assertEqual(receipt["ok"], False)
        self.assertEqual(receipt["code"], expected, receipt)
        self.assertNotIn("still.jpg", self.outputs())
        self.assertNotIn("video.mp4", self.outputs())
        self.assertNotIn("render.json", self.outputs())

    def test_contract_violations_are_refused_without_output(self):
        cases = [
            ("wrong-nq.npz", dict(frames=10, rate=50, columns=2), "trajectory_contract"),
            ("int-dtype.npz", dict(frames=10, rate=50, dtype="i4"), "trajectory_contract"),
            ("bool-camera.npz", dict(frames=10, rate=50, with_camera=np.array(["a", "b"])), "trajectory_contract"),
        ]
        for name, kwargs, expected in cases:
            path = self.trajectory(name, **kwargs)
            shutil.rmtree(self.output, ignore_errors=True)
            code, receipt, completed = self.render("--trajectory", path)
            self.assert_refused(code, receipt, expected, completed)

        # NaN inside qpos.
        path = os.path.join(self.root, "nan.npz")
        np.savez(path, qpos=np.array([[0.1], [np.nan]]))
        code, receipt, completed = self.render("--trajectory", path)
        self.assert_refused(code, receipt, "trajectory_contract", completed)

        # Time that does not increase, and time of the wrong length.
        for name, time_values in (("time-flat.npz", [0.0, 0.0, 0.1]), ("time-short.npz", [0.0, 0.1])):
            path = os.path.join(self.root, name)
            np.savez(path, qpos=np.zeros((3, 1)), time=np.array(time_values))
            code, receipt, completed = self.render("--trajectory", path)
            self.assert_refused(code, receipt, "trajectory_contract", completed)

        # No qpos array at all.
        path = os.path.join(self.root, "no-qpos.npz")
        np.savez(path, qvel=np.zeros((3, 1)))
        code, receipt, completed = self.render("--trajectory", path)
        self.assert_refused(code, receipt, "trajectory_contract", completed)

        # An unknown camera in the archive and on the command line.
        path = self.trajectory("bad-camera.npz", frames=10, rate=50, with_camera="nope")
        code, receipt, completed = self.render("--trajectory", path)
        self.assert_refused(code, receipt, "camera_not_found", completed)
        code, receipt, completed = self.render("--camera", "nope")
        self.assert_refused(code, receipt, "camera_not_found", completed)

        # Not an .npz at all.
        path = os.path.join(self.root, "garbage.npz")
        with open(path, "wb") as handle:
            handle.write(b"not a zip")
        code, receipt, completed = self.render("--trajectory", path)
        self.assertEqual(code, 2)
        self.assertEqual(receipt["code"], "trajectory_unreadable")

    def test_oversized_trajectory_is_refused(self):
        path = os.path.join(self.root, "huge.npz")
        with open(path, "wb") as handle:
            handle.write(b"PK\x03\x04")
            handle.truncate(64 * 1024 * 1024 + 1)
        code, receipt, completed = self.render("--trajectory", path)
        self.assert_refused(code, receipt, "trajectory_too_large", completed)

    def test_broken_model_is_refused(self):
        with open(self.model, "w", encoding="utf-8") as handle:
            handle.write("<mujoco><worldbody><body><joint type='nope'/></body></worldbody></mujoco>")
        code, receipt, completed = self.render()
        self.assert_refused(code, receipt, "model_compile_failed", completed)

    def test_wall_clock_budget_stops_the_render_without_a_receipt(self):
        self.trajectory(frames=600, rate=50)
        code, receipt, completed = self.render(
            "--trajectory", os.path.join(self.root, "swing.npz"),
            width=1280, height=960, budget=1,
        )
        self.assertEqual(code, 2, completed.stdout + completed.stderr)
        self.assertEqual(receipt["code"], "time_budget_exceeded")
        self.assertNotIn("render.json", self.outputs())

    def test_invalid_arguments_are_refused(self):
        code, receipt, completed = self.render(width=321)
        self.assert_refused(code, receipt, "invalid_argument", completed)


if __name__ == "__main__":
    program = unittest.main(verbosity=2, exit=False, argv=[sys.argv[0], *sys.argv[1:]])
    result = program.result
    ran = result.testsRun - len(result.skipped)
    print(
        "[robot-pack-render.test] %s ran=%d skipped=%d failures=%d errors=%d"
        % (
            "PASS" if result.wasSuccessful() and ran > 0 else ("SKIP" if result.wasSuccessful() else "FAIL"),
            ran,
            len(result.skipped),
            len(result.failures),
            len(result.errors),
        )
    )
    sys.exit(0 if result.wasSuccessful() else 1)
