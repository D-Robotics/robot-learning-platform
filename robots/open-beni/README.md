# Open-Beni wheel-legged biped

This pack declares a simulation-only contract for the open-source Mondo Robotics wheel-legged biped. It uses the upstream MIT-licensed model and policy. The platform catalog exposes the adapter, evidence and task metadata. Play and evaluation use the upstream and research workspaces. Physical RDK X5 remains `hw_pending`. [Upstream source](https://github.com/Mondo-Robotics/open-beni) · [MIT license](LICENSE)

## Fetch and play

From a directory outside the platform checkout, clone the full upstream repository so the MJCF can load its companion meshes and textures. Use the upstream lockfile for dependencies.

```bash
git clone https://github.com/Mondo-Robotics/open-beni.git
cd open-beni
uv sync --locked
uv run play Beni-Jump-Flat --checkpoint-file assets/models/policy.pt --num-envs 1 --viewer viser
```

The model is `assets/beni_base/mjcf/beni.xml`, with meshes and textures under `assets/beni_base/`. The URDF lives at `assets/beni_base/urdf/beni.urdf`. Upstream registers `Beni-Velocity-Flat` and `Beni-Jump-Flat` in `python/beni_rl/__init__.py`. For reproduction, compare the checkout's asset bytes against the hashes in the archived stress summary before running the evaluator. If they differ, obtain the matching upstream revision from the full run archive. [Upstream play instructions](https://github.com/Mondo-Robotics/open-beni#evaluation)

## Policy and actuation contract

[`adapters/open-beni.json`](../../adapters/open-beni.json) declares a 40-D observation input and seven action outputs at 100 Hz, with a 2 ms simulation step and decimation 5. The recurrent hidden state is a separate ONNX input/output. The 40 values comprise base angular velocity, projected gravity, velocity command, joint position and velocity, previous action, base pose command, gimbal command, head angular velocity and jump command. Slot ranges are in the stress summary.

| Action indices | Upstream joints in order | Output meaning                                                           |
| -------------- | ------------------------ | ------------------------------------------------------------------------ |
| 0–3            | `L1`, `R1`, `L2`, `R2`   | Position offsets with upstream default pose and 0.25 rad per unit action |
| 4–5            | `LW`, `RW`               | Wheel velocity targets, 20 rad/s per unit action                         |
| 6              | `head_yaw_joint`         | Gimbal position offset, 0.5 rad per unit action                          |

`head_roll_joint` is outside the policy action vector. The upstream knee motor model adds a nonlinear passive spring on `L2` and `R2`. For knee position θ in radians and spring scale s, its simulated torque in N·m is `s × (0.22 sin(θ − 1) + 0.15 sin(2(θ − 1)))`. The combined actuator torque is clamped using the configured simulation effort limit. Preserve this model and action scaling when comparing with the upstream policy. [Joint ordering and scaling](https://github.com/Mondo-Robotics/open-beni/blob/main/python/beni_rl/beni_robot.py) · [Spring model](https://github.com/Mondo-Robotics/open-beni/blob/main/python/beni_rl/actuator.py)

## Evaluation tasks and evidence

The [Open-Beni RL adapter](../../engines/open-beni-rl-adapter/README.md) supports explicit local-worker training of the velocity/jump contract. Catalog entries currently expose the archived evaluations. Shared stress evaluation and numerical checks are described in the [locomotion RL core](../../engines/locomotion-rl-core/README.md).

| Task                                                                  | Archived result                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`open-beni-velocity-jump`](../../tasks/open-beni-velocity-jump.json) | Native MuJoCo stress gate **failed**. The nominal tracking, added-delay and friction sweep cases failed. The tested impulse recovery cases and standing jump passed. The jump command targeted 0.18 m of base rise. The benchmark separately measured ONNX Runtime CPU FP32 `session.run` with recurrent state feedback on x86_64. [Stress summary](evidence/beni1-stress-summary.json)                                                                            |
| [`open-beni-depth-parkour`](../../tasks/open-beni-depth-parkour.json) | On one simulated course, the depth-guided rollout finished, cleared the bar and hurdle, and recorded zero body or head collisions. The blind rollout timed out at the first pillar. The evaluator used simulated odometry and an 80×60 gimbal-mounted `depth_front` camera with a 4×4 feature grid, 50 Hz capture and 40 ms simulated latency. The supervisor issued commands to the 40-D actor. [Depth-course summary](evidence/beni2-depth-parkour-summary.json) |

Run the research workspace's `sim2sim/eval_open_beni_rdk.py --beni-root <checkout>` for the stress cases. The course uses `sim2sim/eval_open_beni_depth_parkour.py --beni-root <checkout> --policy <checkout>/assets/models/policy.onnx --seed 2 --bpu-latency-ms 40 --noise-scale 1`. Both scripts accept `--output-dir` and `--record-video`. The stress report fingerprints its `policy_best.onnx` actor. The course report names `policy.onnx` and does not record its hash. Each included summary fingerprints its source report.
