# Open-Beni RL adapter

The local worker routes `training.engine="open-beni-rl"` to the Open-Beni adapter. It loads `beni_rl.train.TrainConfig.from_task` and submits the resulting configuration to the upstream MJLab trainer. The supported task is `open-beni-velocity-jump`, with upstream `Beni-Jump-Flat` as the default and `training.upstreamTaskId="Beni-Velocity-Flat"` as the alternate.

The adapter validates 40 observations, seven actions, and 100 Hz control. Open-Beni advances 2 ms per physics step and five physics steps per decision. Leg position offsets use 0.25 rad per unit action, wheel targets use 20 rad/s per unit, and the gimbal offset uses 0.5 rad per unit. The upstream knee spring contributes torque `s [0.22 sin(θ − 1) + 0.15 sin(2(θ − 1))]` N·m at knee angle `θ` in radians and spring scale `s`. [Robot and action contract](../../robots/open-beni/README.md)

## Configure the CUDA worker

Run these commands on the GPU host. Replace `/srv/robot-learning-platform` with the platform checkout. The worker needs a CUDA-visible GPU and the Open-Beni checkout's locked Python environment, including its ONNX Runtime development dependency.

```bash
git clone https://github.com/Mondo-Robotics/open-beni.git "$HOME/open-beni"
cd "$HOME/open-beni"
uv sync --locked
uv run --no-sync python -m beni_rl.train Beni-Jump-Flat --help

export RDK_OPEN_BENI_DIR="$PWD"
export RDK_SIM2REAL_TRAIN_ENGINES_JSON='{"open-beni-rl":{"executable":"'"$PWD"'/.venv/bin/python","args":["/srv/robot-learning-platform/engines/open-beni-rl-adapter/adapter.py"]}}'
cd /srv/robot-learning-platform
npm run dev:local-worker
```

The example sets the worker engine table for a dedicated process. On a shared worker, add the `open-beni-rl` entry to the existing table. The worker's normal host, token and account settings apply. If `RDK_OPEN_BENI_DIR` is unset, the adapter checks `~/open-beni` and `/opt/open-beni`. Training selects the first visible CUDA device and uses `uv run --no-sync`. [Worker operations](../operations.md) · [Upstream training and export](https://github.com/Mondo-Robotics/open-beni)

Submit the following JSON to the configured worker's authenticated `POST /train` endpoint. The workbench recommendation depends on the platform catalog validation.

```json
{
  "schemaVersion": 1,
  "contractId": "open-beni-velocity-jump-policy-v1",
  "contract": {
    "id": "open-beni-velocity-jump-policy-v1",
    "observationSize": 40,
    "actionSize": 7,
    "controlHz": 100
  },
  "model": { "modelId": "open-beni-velocity-jump", "version": "0.1.0" },
  "taskId": "open-beni-velocity-jump",
  "training": {
    "engine": "open-beni-rl",
    "profile": "smoke",
    "numEnvs": 64,
    "maxIterations": 5,
    "seed": 42
  }
}
```

## Robust fine-tuning

Set `training.robustSim2Real=true` or `robustDomainRand=true` in the request, or append `--robust-sim2real` to the adapter's worker arguments. The adapter saves the profile in the job's training configuration and applies it to the native simulator.

| Parameter              | Applied value                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delay_ramp_ms`        | `[4, 60]` for actuator command lag. The lower bound is two 2 ms physics ticks. The uniform sampling cap ramps from 2 to 30 ticks, with the cap updated at environment resets. |
| `wheel_friction_range` | `[0.25, 1.15]` for both wheel collision geoms with shared startup sampling.                                                                                                   |
| `push_force_n`         | `27.5` as the magnitude bound of the native `base_link` force sampler. The native 10 ms pulse duration gives 0.275 N·s at the bound on a force component.                     |
| `base_mass_scale`      | `[0.90, 1.10]` applied to `base_link` mass at startup. It represents a mass change at the center of mass with the original rotational inertia.                                |

The cap at control step `t` is `2 + floor(28 min(t, R) / R)` physics ticks, where `R = max(1, (maxIterations − 1) × numStepsPerEnv)`. The schedule uses steps elapsed in the new run. If the worker supplies a checkpoint file, the adapter resumes it. Otherwise, the robust profile resumes `assets/models/policy_best.pt` when present and starts a fresh run when it is absent. [Archived stress cases](../../robots/open-beni/evidence/beni1-stress-summary.json)

## Output and evidence

- The worker supplies `RDK_SIM2REAL_REQUEST_FILE`, `RDK_SIM2REAL_RESULT_FILE` and the job directory. Exit 2 identifies an invalid request. Exit 3 identifies an unavailable checkout, CUDA or training stack. The adapter publishes a completed result only after training, export, and parity pass.
- Live iteration points use upstream mean reward and mean episode length. The worker's legacy `recentSuccess` curve field carries the episode-length fraction of a 20 s episode.
- The CPU FP32 gate requires `obs[B,40]`, an FP32 action output `[B,7]` and one GRU state pair `[1,B,512]` named `h_in`/`h_out` or `hidden_in`/`hidden_out`. Eight seeded observation probes feed recurrent state forward. The gate requires finite outputs and `max(abs(reference − onnx)) < 1e-5` on actions and hidden state against an independent reference rollout from the same checkpoint. Probes exercise numerical export parity. The stress evaluator provides task-level evidence.
- `training-summary.json` records the configuration, checkpoint and export gate. SHA-256 binds the input request, configuration, checkpoint and ONNX bytes. Successful results report `physicsBackend="mjlab-mujoco-warp"`, `cuda=true`, and `deployable=false`. The archive retains a failed simulation stress gate for the reference policy. The robust candidate and physical X5 evidence remain pending.

```bash
npm run verify:open-beni-rl-adapter
```

See the [reusable locomotion utilities](locomotion-rl-core.md) for paired evaluation and deployment admission.
