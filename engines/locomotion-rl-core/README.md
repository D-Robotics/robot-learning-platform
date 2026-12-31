# Locomotion RL core

Shared Python utilities for AMP, privileged-state distillation, FP32 ONNX parity, four-axis stress evaluation, and freshness and output gates for two-rate control. Each robot supplies its policy, simulator, observation layout and physical success criteria through its own adapter or evaluation harness.

```bash
python -m pip install --require-hashes -r engines/locomotion-rl-core/requirements.txt
npm run verify:locomotion-rl-core
python -B -m unittest discover -s engines/locomotion-rl-core/tests -v
```

The suite includes synthetic cases for the shared contracts. PyTorch and ONNX Runtime enable the tensor and numerical export tests. The evidence requirements for a specific robot remain in its pack. Hardware admission is `hw_pending` until validated on the target board. [Core interfaces and equations](../../docs/engines/locomotion-rl-core.md) · [Sim2Real specification](../../docs/research/rl-locomotion-sim2real-spec.md)
