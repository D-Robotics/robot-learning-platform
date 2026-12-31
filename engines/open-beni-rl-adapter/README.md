# Open-Beni RL worker adapter

`open-beni-rl` runs the MIT-licensed Open-Beni trainer with MJLab, MuJoCo Warp, and rsl-rl PPO. It uses the upstream single-layer GRU-512 actor and passive knee actuator. The worker accepts one 40-element FP32 observation and returns seven actions at 100 Hz. [Open-Beni source](https://github.com/Mondo-Robotics/open-beni)

```bash
npm run verify:open-beni-rl-adapter
python -B -m unittest discover -s engines/open-beni-rl-adapter -v
```

The portable suite covers request validation, missing-stack refusal, iteration parsing, robust configuration, and ONNX signature checks. Install the pinned NumPy dependency to exercise recurrent state feedback, finite output checks, and numerical parity with a fake session.

```bash
python -m pip install --require-hashes -r engines/open-beni-rl-adapter/requirements.txt
```

The CUDA worker uses the Open-Beni checkout's own `uv.lock`. For worker registration, request fields, and result semantics, see the [engine guide](../../docs/engines/open-beni-rl-adapter.md). Physical X5 execution is `hw_pending`. The platform pack records the [native MuJoCo stress verdict](../../robots/open-beni/evidence/beni1-stress-summary.json) separately from adapter verification.
