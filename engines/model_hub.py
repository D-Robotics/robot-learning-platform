"""Check an inline ONNX graph. Evaluate only recognized controller architectures."""
import hashlib
import contextlib
import json
import sys
from pathlib import Path


def no_external_data(message):
    # Include attributes and nested graphs, not only top-level initializers.
    if isinstance(message, onnx.TensorProto):
        if message.external_data or message.data_location == onnx.TensorProto.EXTERNAL:
            raise ValueError("external tensor")
    for field, value in message.ListFields():
        if field.message_type:
            repeated = field.is_repeated if hasattr(field, "is_repeated") else field.label == field.LABEL_REPEATED
            for child in (value if repeated else [value]):
                no_external_data(child)


def score(model):
    """Reconstruct only the exported 20 → 128 → 128 → 4 network from finite weights."""
    import numpy as np
    from onnx import numpy_helper

    graph = model.graph
    if len(graph.input) != 1 or len(graph.output) != 1 or len(graph.node) != 6:
        raise ValueError("network")
    for port, width in ((graph.input[0], 20), (graph.output[0], 4)):
        tensor = port.type.tensor_type
        dims = tensor.shape.dim
        if (tensor.elem_type != onnx.TensorProto.FLOAT or len(dims) != 2
                or dims[0].dim_value not in (0, 1) or dims[1].dim_value != width):
            raise ValueError("port")
    weights = {p.name: p for p in graph.initializer}
    source = graph.input[0].name
    layers = []
    for index, (inputs, outputs) in enumerate([(20, 128), (128, 128), (128, 4)]):
        dense, activation = graph.node[index * 2:index * 2 + 2]
        if (dense.op_type != "Gemm" or activation.op_type != "Tanh" or activation.attribute
                or len(dense.input) != 3 or dense.input[0] != source
                or list(activation.input) != list(dense.output)):
            raise ValueError("layout")
        attrs = {a.name: onnx.helper.get_attribute_value(a) for a in dense.attribute}
        if dict(alpha=1, beta=1, transA=0, transB=1) != dict(
                dict(alpha=1, beta=1, transA=0, transB=0), **attrs):
            raise ValueError("transpose")
        params = []
        for name, shape in zip(dense.input[1:], [(outputs, inputs), (outputs,)]):
            value = weights[name]
            if tuple(value.dims) != shape or value.data_type != onnx.TensorProto.FLOAT:
                raise ValueError("shape")
            array = numpy_helper.to_array(value)
            if not np.isfinite(array).all():
                raise ValueError("weights")
            params.append(array)
        layers.append(params)
        source = activation.output[0]
    if source != graph.output[0].name:
        raise ValueError("output")

    sys.path.insert(0, str(Path(__file__).resolve().parent / "microduck-football"))
    from football_env import FootballConfig, MicroDuckFootballEnv

    env = MicroDuckFootballEnv(FootballConfig(task="single-goal-kick"))
    goals = 0
    with np.errstate(over="raise", invalid="raise"):
        for n in range(20):
            obs = env.reset(seed=20260920 + n)
            for _ in range(int(env.config.episode_seconds * env.config.control_hz)):
                action = obs
                for weight, bias in layers:
                    action = np.tanh(action @ weight.T + bias)
                obs, _, done, info = env.step(action)
                if done:
                    break
            goals += int(info["goal"])
    return goals


if __name__ == "__main__":
    import onnx

    raw = sys.stdin.buffer.read(50 * 1024 * 1024 + 1)
    try:
        model = onnx.load_model_from_string(raw)
        if (not model.graph.input or not model.graph.output or not model.graph.node
                or model.functions or model.training_info
                or any(item.domain not in ("", "ai.onnx") for item in model.opset_import)):
            raise ValueError("model")
        no_external_data(model)
        onnx.checker.check_model(model)
        protocol = sys.argv[1]
        result = {"sha256": hashlib.sha256(raw).hexdigest(), "protocol": protocol}
        with contextlib.redirect_stdout(sys.stderr):
            if protocol == "football-v1":
                result["goals"] = score(model)
            elif protocol.startswith("motion-v1:"):
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                from model_hub_motion import score_motion, score_dance
                key = protocol.split(":", 1)[1]
                if key.startswith("originman-dance:"):
                    result["cases"] = score_dance(model, key.split(":")[1])
                else:
                    result["cases"] = score_motion(model, key)
            elif protocol != "inspect":
                raise ValueError("protocol")
        print(json.dumps(result))
    except (ImportError, OSError, RuntimeError):
        raise
    except Exception:
        sys.exit(2)
