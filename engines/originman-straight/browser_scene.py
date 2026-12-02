"""Visual-only export of compiled MuJoCo geometry and world body poses."""
import base64
import numpy as np


def packed(array, dtype):
    return base64.b64encode(np.asarray(array, dtype=dtype).tobytes()).decode()


def scene_description(model):
    meshes = {}
    geoms = []
    for i in range(model.ngeom):
        if int(model.geom_group[i]) in (3, 4) or model.geom_rgba[i, 3] <= 0:
            continue
        kind = int(model.geom_type[i])
        if kind not in (0, 6, 7):
            raise ValueError("unsupported_browser_geometry")
        mesh = int(model.geom_dataid[i]) if kind == 7 else None
        if mesh is not None and str(mesh) not in meshes:
            va, vn = int(model.mesh_vertadr[mesh]), int(model.mesh_vertnum[mesh])
            fa, fn = int(model.mesh_faceadr[mesh]), int(model.mesh_facenum[mesh])
            meshes[str(mesh)] = {
                "vertices": packed(model.mesh_vert[va:va+vn], "<f4"),
                "faces": packed(model.mesh_face[fa:fa+fn], "<u4"),
            }
        geoms.append({
            "body": int(model.geom_bodyid[i]), "type": kind, "mesh": mesh,
            "size": model.geom_size[i].tolist(),
            "position": model.geom_pos[i].tolist(),
            "quaternion": model.geom_quat[i].tolist(),
            "rgba": model.geom_rgba[i].tolist(),
        })
    return {"version": 1, "bodyCount": model.nbody, "geoms": geoms, "meshes": meshes}


def visual_sample(env, info):
    import mujoco

    physical = env.physical
    model = physical.model
    data = physical.data
    sample = {
        "time": round(physical.time, 6),
        "bodies": np.concatenate((data.xpos, data.xquat), axis=1).round(7).ravel().tolist(),
        "force": info.get("externalForceWorldN", [0, 0, 0]),
    }
    if getattr(data, "subtree_com", None) is not None and len(data.subtree_com) > 1:
        sample["com"] = [round(float(v), 5) for v in data.subtree_com[1]]
    feet = []
    for foot_name in ("l_ank_roll_link", "r_ank_roll_link"):
        bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, foot_name)
        if bid >= 0:
            feet.append([round(float(v), 5) for v in data.xpos[bid]])
    if feet:
        sample["feet"] = feet
    if model.nu > 0 and getattr(data, "actuator_force", None) is not None:
        stress = [0.0] * int(model.nbody)
        effort = max(0.5, float(getattr(physical.config, "effort", 1.5)))
        for aid in range(int(model.nu)):
            jnt = int(model.actuator_trnid[aid, 0])
            if 0 <= jnt < int(model.njnt):
                bid = int(model.jnt_bodyid[jnt])
                if 0 <= bid < len(stress):
                    ratio = min(1.0, abs(float(data.actuator_force[aid])) / effort)
                    if ratio > stress[bid]:
                        stress[bid] = round(ratio, 3)
        sample["stress"] = stress
    return sample
