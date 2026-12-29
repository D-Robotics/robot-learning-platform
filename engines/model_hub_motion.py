"""Short CPU MuJoCo checks for sharing. Never execute an uploaded ONNX graph."""
import math
import os
from pathlib import Path
import sys

import numpy as np
import onnx
from onnx import numpy_helper


def mlp(model, inputs=61, outputs=14, normalized=True):
    """Read only a bounded chain of dense layers, with no graph interpreter."""
    g = model.graph
    if len(g.input) != 1 or len(g.output) != 1 or g.sparse_initializer:
        raise ValueError("ports")
    for port, width in ((g.input[0], inputs), (g.output[0], outputs)):
        t = port.type.tensor_type
        dims = t.shape.dim
        if (t.elem_type != onnx.TensorProto.FLOAT or len(dims) != 2
                or dims[0].dim_value not in (0, 1) or dims[1].dim_value != width):
            raise ValueError("tensor")
    node = list(g.node)
    if not 1 <= len(node) <= 16 or any(n.domain or len(n.output) != 1 for n in node):
        raise ValueError("nodes")
    params = {p.name: p for p in g.initializer}
    source = g.input[0].name
    if source in params:
        raise ValueError("constant input")

    def weight(name, shape):
        p = params[name]
        if tuple(p.dims) != shape or p.data_type != onnx.TensorProto.FLOAT:
            raise ValueError("weights")
        a = numpy_helper.to_array(p)
        if not np.isfinite(a).all():
            raise ValueError("nonfinite")
        return a

    if normalized:
        norm = []
        for op in ("Sub", "Div"):
            n = node.pop(0)
            if n.op_type != op or n.input[0] != source or n.attribute:
                raise ValueError("normalization")
            source = n.output[0]
            shape = tuple(params[n.input[1]].dims)
            if shape not in ((inputs,), (1, inputs)):
                raise ValueError("shape")
            norm.append(weight(n.input[1], shape).reshape(-1))
        mean, std = norm
        if np.any(std <= 0):
            raise ValueError("std")
    layers = []
    width = inputs
    while node:
        n = node.pop(0)
        if n.op_type != "Gemm" or len(n.input) != 3 or n.input[0] != source:
            raise ValueError("dense")
        attrs = dict(alpha=1, beta=1, transA=0, transB=0)
        attrs.update({a.name: onnx.helper.get_attribute_value(a) for a in n.attribute})
        if attrs != dict(alpha=1, beta=1, transA=0, transB=1):
            raise ValueError("transpose")
        size = params[n.input[1]].dims[0]
        if size < 1 or size > 1024:
            raise ValueError("width")
        w, b = weight(n.input[1], (size, width)), weight(n.input[2], (size,))
        width, source = size, n.output[0]
        op = None
        if node:
            act = node.pop(0)
            op = act.op_type
            if (list(act.input) != [source] or op not in ("Elu", "Tanh", "Relu")
                    or any(op != "Elu" or a.name != "alpha" or a.f != 1 for a in act.attribute)):
                raise ValueError("activation")
            source = act.output[0]
        layers.append((w, b, op))
    if width != outputs or source != g.output[0].name:
        raise ValueError("output")

    def actor(obs):
        x = np.asarray(obs, dtype=np.float32)
        if x.shape != (inputs,):
            raise ValueError("observation")
        if normalized:
            x = (x - mean) / std
        for w, b, op in layers:
            x = w @ x + b
            if op == "Elu":
                x = np.where(x < 0, np.expm1(np.minimum(x, 0)), x)
            elif op == "Tanh":
                x = np.tanh(x)
            elif op == "Relu":
                x = np.maximum(x, 0)
        if not np.isfinite(x).all():
            raise ValueError("nonfinite action")
        return x
    return actor


def scene(mj, dino, skill, infer):
    if dino:
        from mjlab_microduck.rdk_dino.robot import resources, contact_profiles
        from mjlab_microduck.rdk_dino.cpu_actuator import load_rdk_dino_model
        spec = mj.MjSpec.from_file(str(resources.SCENE_XML))
        # Only display meshes use the upstream low-detail variant. Keep collision geometry.
        spec.compiler.usethread = False
        resources.apply_visual_lod(spec)
        ground = skill in ("standup-supine", "stand", "kick")
        contact_profiles.apply_contact_profile(spec, rdk_dino=True,
                                               profile="ground" if ground else "walk")
        spec.option.integrator = mj.mjtIntegrator.mjINT_IMPLICITFAST
        spec.option.solver = mj.mjtSolver.mjSOL_NEWTON
        spec.option.iterations = 10
        spec.option.ls_iterations = 20
        spec.option.ls_tolerance = .01
        motor = load_rdk_dino_model(resources.BAM_DEFAULT_KP_FW, 7.7, None)
    else:
        xml = Path(os.getenv("RDK_MICRODUCK_RL_DIR", "/opt/sim2real-web/microduck_rl"))
        spec = mj.MjSpec.from_file(str(xml / infer.MICRODUCK_XML))
        motor = infer.load_bam_model(infer.BAM_KP_FW, 7.7, None)
    if skill == "kick":
        pos = [.09, .042, .035]
        ball = spec.worldbody.add_body(name="hub_ball", pos=pos, mass=.015,
                                      ipos=[0., 0., 0.], inertia=[1.225e-5]*3, explicitinertial=True)
        ball.add_freejoint(name="ball_free")
        ball.add_geom(name="hub_sphere", type=mj.mjtGeom.mjGEOM_SPHERE,
                      size=[.035, 0., 0.], friction=[.5, .005, .0012], condim=6)
        for key in spec.keys:
            key.qpos = np.r_[key.qpos, pos, 1., 0., 0., 0.]
    return infer.load_mujoco_with_bam(spec, motor, .005, 0., 6.)[:3]


def score_motion(model, task, trace=None):
    import mujoco as mj
    root = Path(os.getenv("RDK_RDKDINO_RL_DIR", "/opt/rdkdino_rl"))
    sys.path[:0] = [str(root / "scripts"), str(root / "src")]
    import infer_policy as infer
    import eval_rdk_dino_standup as standup

    robot, skill = task.split("-", 1)
    dino = robot == "rdkdino"
    actor = mlp(model)
    m, d, ctrl = scene(mj, dino, skill, infer)
    ids = m.actuator_trnid[:, 0]
    names = [m.joint(int(i)).name for i in ids]
    meta = {p.key: p.value for p in model.metadata_props}
    if (len(names) != 14 or names != meta["joint_names"].split(",")
            or float(meta["action_scale"]) != 1.):
        raise ValueError("joint contract")
    home = np.array(meta["default_joint_pos"].split(","), np.float32)
    ref = np.array(meta.get("policy_joint_reference", meta["default_joint_pos"]).split(","), np.float32)
    if any(a.shape != (14,) or not np.isfinite(a).all() or np.abs(a).max() > 3.2 for a in (home, ref)):
        raise ValueError("reference")
    key = m.key("home" if dino else "STAND").id
    q, v = m.jnt_qposadr[ids], m.jnt_dofadr[ids]
    trunk = m.body("trunk_base").id
    sensor = m.sensor("imu_ang_vel").id
    site, gyro = m.sensor_objid[sensor], m.sensor_adr[sensor]
    if skill == "standup-supine":
        # Same tail-height and tilt criterion as the upstream CPU stand-up test.
        class Session:
            def run(self, _, feed):
                return [actor(feed["obs"][0])[None, :]]
        bundle = (Session(), "obs", "action", home, ref, 1.)
        results = []
        for pitch, roll in [(-58, 0), (-90, -15), (-90, 0), (-90, 15), (-120, 0)]:
            result = standup.run_single_case(
                m, d, ctrl, bundle, shell_mu=1., foot_mu=1., bucket="supine",
                case_name="hub", pitch_deg=pitch, roll_deg=roll, duration_s=6.,
                delay_steps=4, joint_noise_std=0., seed=7)
            results.append(bool(result.stood))
        return results

    def trial(i):
        mj.mj_resetDataKeyframe(m, d, key)
        if not dino:
            d.qpos[q] = home
        cmd = np.zeros(13, dtype=np.float32)
        if skill == "walk":
            commands = ([(.10, 0), (.15, 0), (.20, 0), (.12, .45), (.12, -.45)] if dino else
                        [(.25, 0), (.275, 0), (.30, 0), (.25, .50), (.25, -.50)])
            cmd[0], cmd[2] = commands[i]
        if skill == "kick":
            ball = m.body("hub_ball").id
            ball_q = m.joint("ball_free").qposadr[0]
            d.qpos[ball_q:ball_q+3] = [.09 + .004*(i-2), .042, .035]
            start_ball = d.qpos[ball_q]
        m.dof_damping[ctrl.dof_indexes] = 0.
        m.dof_frictionloss[ctrl.dof_indexes] = 0.
        mj.mj_forward(m, d)
        ctrl.reset(d.qpos)
        if hasattr(ctrl.model.actuator, "reset"):
            ctrl.model.actuator.reset()
        ctrl.last_ts = d.time
        last = np.zeros(14, dtype=np.float32)
        prev = d.qvel[v].copy()
        start = d.qpos[:2].copy()
        stable, touched = 0, False
        for step in range(125):
            if step == 35 and skill in ("recover", "stand"):
                axis, speed = [(0,.22), (0,-.22), (1,.16), (1,-.16), (0,.27)][i]
                d.qvel[axis] += speed * (1 if skill == "recover" else .35)
            mat = d.xmat[trunk].reshape(3, 3)
            angular = d.sensordata[gyro:gyro+3]
            if dino:
                angular = mat.T @ (d.site_xmat[site].reshape(3, 3) @ angular)
            obs = np.concatenate((angular, -mat[2], d.qpos[q]-home, prev if dino else d.qvel[v], last, cmd))
            action = actor(obs)
            prev = d.qvel[v].copy()
            for _ in range(4):
                ctrl.q_target[:] = ref + (last if dino else action)
                ctrl.update()
                mj.mj_step(m, d)
                if skill == "kick" and not touched:
                    for contact in d.contact:
                        pair = m.geom_bodyid[[contact.geom1, contact.geom2]]
                        foot = any("foot" in m.body(int(j)).name for j in pair) or any(
                            "foot" in m.geom(int(j)).name for j in (contact.geom1, contact.geom2))
                        if ball in pair and foot:
                            touched = True
            last = action
            if trace is not None:
                trace(m, d, i, step)
            vertical = d.xmat[trunk, 8]
            if (not np.isfinite(d.qpos).all() or d.qpos[2] < .06 or vertical < .643
                    or abs(d.time - (step + 1) * .02) > .0001):
                return False
            stable = stable + 1 if vertical >= .94 and d.qpos[2] >= .095 else 0
        x, y = d.qpos[:2] - start
        yaw = math.atan2(d.xmat[trunk, 3], d.xmat[trunk, 0])
        if skill == "walk":
            return bool(.12 <= x < 1.65*2.5*cmd[0] and abs(y) < .32
                        and abs(yaw-2.5*cmd[2]) < .68)
        if skill == "kick":
            return bool(touched and d.qpos[ball_q]-start_ball >= .15 and stable >= 10)
        if skill in ("stand", "recover"):
            return bool(stable >= 25 and math.hypot(x, y) < (.18 if skill == "recover" else .1)
                        and np.linalg.norm(d.qvel[:2]) < .17)
        raise ValueError("task")
    return [trial(i) for i in range(5)]


def score_dance(model, action):
    """Reuse the training engine's style, contact and completion checks."""
    import hashlib
    import json
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here / "originman-dance-ppo"))
    from adapter import environment_for_contract, policy_metadata
    from train import evaluate
    from calibrated_motions import MESH_SCENE

    catalog = here.parent / "services/sim2real-web/public/originman-dance-references"
    if action not in {"single-arm-wave", "squat-rise", "alternating-knee-lift", "arms-overhead",
                      "side-tap", "cross-and-open", "weight-shift", "open-pose", "side-lean",
                      "alternating-arms"}:
        raise ValueError("dance")
    # Only the installed choreography and scene can define the benchmark.
    spec = json.loads((catalog / action / "verification.json").read_text())
    meta = {p.key: p.value for p in model.metadata_props}
    modern = any(k.startswith("rdk.") for k in meta)
    scene_id = meta.get("rdk.scene.sha256", spec["sceneSha256"])
    if scene_id not in (MESH_SCENE, spec["sceneSha256"]):
        raise ValueError("scene")
    bundle = Path(os.environ["RDK_ORIGINMAN_DANCE_EVAL_BUNDLE_ROOT"]) / scene_id
    if hashlib.sha256((bundle / "model/scene.xml").read_bytes()).hexdigest() != scene_id:
        raise RuntimeError("scene mismatch")
    contract = meta.get("rdk.contract.id", spec["contractId"])
    if contract not in ("custom-policy-originman-dance-v1", "custom-policy-originman-dance-v2"):
        raise ValueError("contract")
    frame = "rdk.metrics.frame" in meta
    if frame and (scene_id != MESH_SCENE or not contract.endswith("-v2")):
        raise ValueError("frame")
    if model.graph.node[0].op_type == "Gather":
        # The only mutable tensor in this exporter is its phase table. Check
        # topology and every other constant against the server-owned template.
        import onnxruntime as ort
        template = onnx.load(catalog / action / "policy.onnx")
        commands = next(p for p in model.graph.initializer if p.name == "commands")
        if list(commands.dims) != [1025, 18] or commands.data_type != onnx.TensorProto.FLOAT:
            raise ValueError("phase table")
        values = numpy_helper.to_array(commands)
        if not np.isfinite(values).all():
            raise ValueError("phase values")
        target = next(p for p in template.graph.initializer if p.name == "commands")
        target.CopyFrom(numpy_helper.from_array(values, "commands"))
        if template.graph != model.graph or template.opset_import != model.opset_import:
            raise ValueError("template")
        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        session = ort.InferenceSession(template.SerializeToString(), options, providers=["CPUExecutionProvider"])

        def predict(obs):
            return session.run(["action"], {"observation": obs[None, :]})[0][0]
    else:
        predict = mlp(model, inputs=78, outputs=18, normalized=False)

    env = environment_for_contract({"id": contract})(bundle, spec["config"], training=False,
                                                     legacy_timing=not modern, section_frame=frame)
    try:
        expected = policy_metadata(contract, scene_id, env.names, section_frame=frame)
        if modern and any(meta.get(key) != value for key, value in expected.items()):
            raise ValueError("action order")

        def actor(obs):
            action = predict(obs)
            if not np.isfinite(action).all():
                raise ValueError("nonfinite action")
            return action.clip(-1, 1)

        return [bool(evaluate(env, actor, bpm)["allSectionsPassed"]) for bpm in (95, 100, 105)]
    finally:
        env.close()
