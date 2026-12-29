"""Generate browser practice targets from the local physics service's reference gait."""
from pathlib import Path
import hashlib
import json
import sys
import numpy as np

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "services/rdkdino-web"))
import app

runtime = app._runtime_snapshot()
for cm in (8, 12, 18):
    robot = app._load_robot(runtime)
    robot.policy.set_vel_cmd(cm / 100, 0, 0)
    rows = []
    for i in range(180):
        action = np.asarray(robot.policy.infer(), dtype=np.float32)
        runtime.infer_policy.step_velocity_physics(robot.model, robot.data, robot.controller, robot.policy, action)
        pose = robot.data.qpos.tolist()
        assert len(pose) == 21 and np.all(np.isfinite(pose)) and robot.data.xmat[robot.trunk_id, 8] > .7
        rows.append([round(a, 6) for a in pose])
    clip = dict(id=f"walk-{cm}", fps=50, joints=robot.joint_names, frames=rows,
                source="Hiwonder RDKDino · MuJoCo · walking.onnx", simulationOnly=True,
                href="https://github.com/Hiwonder/rdkdino_rl",
                license="https://creativecommons.org/licenses/by-nc-sa/4.0/",
                policySha256=hashlib.sha256(runtime.state.policy_path.read_bytes()).hexdigest())
    path = root / f"services/sim2real-web/public/lessons/walk-{cm}.json"
    path.write_text(json.dumps(clip, separators=(',', ':')) + '\n')
    print(cm, robot.joint_names, rows[-1][:3])
