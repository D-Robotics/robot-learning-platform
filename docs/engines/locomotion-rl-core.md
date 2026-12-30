# Locomotion RL core

The core provides training objectives, numerical export checks and evaluation contracts shared across locomotion robots. Each embodiment defines its observations, action projection, actuator limits and the simulator or hardware harness. [Core sources](../../engines/locomotion-rl-core)

## AMP and state estimation

`amp.py` uses a discriminator score `D` to compute the style reward

```text
r_style = max(0, 1 − (D − 1)² / 4)
```

For commanded torque `τ`, effort limit `L > 0` and margin ratio `0 ≤ m < 1`, the quadratic hinge is

```text
p_torque = [max(0, |τ| − mL) / ((1 − m)L)]²
```

It is zero at the margin and one at the limit. Compare candidates with a frozen discriminator and matched seeds. The paired gait gate also checks observable gait and tracking metrics, impact, power and peak joint torque.

`estimator_rma.py` maps a history of deployable observations to explicit state and a latent estimate. The deploy wrapper fuses the history encoder and actor. With the active explicit fields `i`, field weights `w_i`, optional teacher latent `z_T` and action target `a_T`, the loss is

```text
L = Σ_i w_i mean(Huber_δi(x̂_i − x_i)) + λ_latent MSE(ẑ, z_T) + λ_bc(t) MSE(â, a_T)
```

Each explicit field supplies its Huber threshold `δ_i`. The last two terms apply when the corresponding targets are supplied. The BC weight can follow a linear or cosine schedule. FP32 verification runs ONNX Runtime CPU against the reference module and propagates each implementation's recurrent state across the sequence when applicable.

## Stress evaluation and admission

`stress_eval.py` asks an embodiment adapter to run a seeded cell. The default matrix covers control delay, external impulse, friction and terrain, voltage and payload, plus combined cases. Bind disturbance injection and outcome measurement to the robot's simulator before using the report as simulation evidence. Preserve the original denominator and the required safe response for out-of-envelope cells.

Given `p = successes / n` and `z = 1.959963984540054`, the lower endpoint of the two-sided 95% Wilson interval is

```text
L_W = max(0, [p + z²/(2n) − z √(p(1−p)/n + z²/(4n²))] / [1 + z²/n])
```

The evaluator reports zero for this bound when `n=0`. Empty or incomplete evidence cannot establish admission. For a two-rate system, use timestamped perception and robot-specific action envelopes. Measure sensor-to-command latency, deadline misses, fallback, disarm and recovery on the target before claiming hardware verification. [Paired evaluation and two-rate requirements](../research/rl-locomotion-sim2real-spec.md)

```bash
npm run verify:locomotion-rl-core
```

Unit tests exercise synthetic contracts. Simulation and physical results carry their own evidence records. Open-Beni X5 remains `hw_pending`. [Open-Beni engine](open-beni-rl-adapter.md)
