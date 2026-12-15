"""Zero-dependency pure-Python + NumPy ONNX evaluator for small MLP/reference policies.

Allows RDK X5 boards with only factory-installed Python + NumPy (no ``onnxruntime``
wheel and no internet) to execute SHA-256-verified OriginMan MLP and reference-
lookup ONNX policies at 50 Hz with <1e-6 float32 parity against ONNX Runtime.

Security & correctness boundary:
- Parses the ONNX protobuf wire format directly using Python's standard library
  only (no external protobuf package, no ``eval``/``pickle``).
- Rejects external tensor files (``data_location != 0``) so a policy cannot read
  arbitrary paths on the board.
- Strictly whitelists scalar/MLP/indexing operators; any unsupported operator
  (such as ``Conv``, ``LSTM``, ``Attention``, or ``Resize``) raises
  ``UnsupportedOnnxOpError`` fail-closed so the caller prompts to install
  ``onnxruntime`` instead of approximating.
"""

from __future__ import annotations

from dataclasses import dataclass
import struct
from typing import Any

import numpy as np

# ONNX TensorProto.DataType enum -> (numpy dtype, ONNX type string)
_ONNX_DTYPE_MAP: dict[int, tuple[Any, str]] = {
    1: (np.float32, "tensor(float)"),
    2: (np.uint8, "tensor(uint8)"),
    3: (np.int8, "tensor(int8)"),
    5: (np.int16, "tensor(int16)"),
    6: (np.int32, "tensor(int32)"),
    7: (np.int64, "tensor(int64)"),
    9: (np.bool_, "tensor(bool)"),
    10: (np.float16, "tensor(float16)"),
    11: (np.float64, "tensor(double)"),
}

SUPPORTED_ONNX_OPS = frozenset(
    {
        "Abs",
        "Acos",
        "Add",
        "Asin",
        "Atan",
        "Cast",
        "Ceil",
        "Clip",
        "Concat",
        "Constant",
        "Cos",
        "Div",
        "Elu",
        "Equal",
        "Exp",
        "Flatten",
        "Floor",
        "Gather",
        "Gemm",
        "Greater",
        "GreaterOrEqual",
        "Identity",
        "LeakyRelu",
        "Less",
        "LessOrEqual",
        "MatMul",
        "Max",
        "Min",
        "Mul",
        "Neg",
        "Relu",
        "Reshape",
        "Shape",
        "Sigmoid",
        "Sin",
        "Slice",
        "Sqrt",
        "Squeeze",
        "Sub",
        "Tanh",
        "Transpose",
        "Unsqueeze",
        "Where",
    }
)


class UnsupportedOnnxFallbackError(ValueError):
    """Raised when an ONNX model uses an op/feature outside the NumPy MLP subset."""

    def __init__(self, message: str, *, unsupported_op: str | None = None):
        super().__init__(message)
        self.unsupported_op = unsupported_op


@dataclass(frozen=True)
class _PortInfo:
    name: str
    type: str
    shape: list[Any]


# ---- Minimal protobuf wire-format reader -----------------------------------


def _read_varint(buf: memoryview, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    end = len(buf)
    while pos < end:
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return result, pos
        shift += 7
        if shift > 70:
            raise ValueError("corrupt protobuf varint")
    raise ValueError("truncated protobuf varint")


def _to_signed_int64(value: int) -> int:
    return value - (1 << 64) if value >= (1 << 63) else value


def _iter_fields(data: memoryview):
    pos = 0
    end = len(data)
    while pos < end:
        tag, pos = _read_varint(data, pos)
        field_num = tag >> 3
        wire_type = tag & 0x07
        if wire_type == 0:
            val, pos = _read_varint(data, pos)
            yield field_num, wire_type, val
        elif wire_type == 1:
            if pos + 8 > end:
                raise ValueError("truncated fixed64")
            yield field_num, wire_type, bytes(data[pos : pos + 8])
            pos += 8
        elif wire_type == 2:
            length, pos = _read_varint(data, pos)
            if pos + length > end:
                raise ValueError("truncated length-delimited field")
            yield field_num, wire_type, data[pos : pos + length]
            pos += length
        elif wire_type == 5:
            if pos + 4 > end:
                raise ValueError("truncated fixed32")
            yield field_num, wire_type, bytes(data[pos : pos + 4])
            pos += 4
        else:
            raise ValueError(f"unsupported protobuf wire type {wire_type}")


def _decode_packed_varints(data: memoryview) -> list[int]:
    out: list[int] = []
    pos = 0
    end = len(data)
    while pos < end:
        val, pos = _read_varint(data, pos)
        out.append(_to_signed_int64(val))
    return out


def _parse_tensor(data: memoryview) -> tuple[str, np.ndarray]:
    dims: list[int] = []
    data_type = 0
    name = ""
    raw_data: bytes | None = None
    float_vals: list[float] = []
    int32_vals: list[int] = []
    int64_vals: list[int] = []
    double_vals: list[float] = []
    data_location = 0

    for field_num, wire_type, val in _iter_fields(data):
        if field_num == 1:  # dims
            if wire_type == 2:
                dims.extend(_decode_packed_varints(val))
            else:
                dims.append(_to_signed_int64(val))
        elif field_num == 2:  # data_type
            data_type = int(val)
        elif field_num == 4:  # float_data
            if wire_type == 2:
                float_vals.extend(np.frombuffer(val, dtype="<f4").tolist())
            else:
                float_vals.append(struct.unpack("<f", val)[0])
        elif field_num == 5:  # int32_data
            if wire_type == 2:
                int32_vals.extend(_decode_packed_varints(val))
            else:
                int32_vals.append(_to_signed_int64(val))
        elif field_num == 7:  # int64_data
            if wire_type == 2:
                int64_vals.extend(_decode_packed_varints(val))
            else:
                int64_vals.append(_to_signed_int64(val))
        elif field_num == 8:  # name
            name = bytes(val).decode("utf-8")
        elif field_num == 9:  # raw_data
            raw_data = bytes(val)
        elif field_num == 10:  # double_data
            if wire_type == 2:
                double_vals.extend(np.frombuffer(val, dtype="<f8").tolist())
            else:
                double_vals.append(struct.unpack("<d", val)[0])
        elif field_num == 14:  # data_location
            data_location = int(val)

    if data_location != 0:
        raise UnsupportedOnnxFallbackError(
            f"ONNX tensor '{name}' uses external data location ({data_location})"
        )
    if data_type not in _ONNX_DTYPE_MAP:
        raise UnsupportedOnnxFallbackError(
            f"ONNX tensor '{name}' uses unsupported data_type {data_type}"
        )
    np_dtype, _ = _ONNX_DTYPE_MAP[data_type]
    shape = tuple(dims)
    if raw_data is not None:
        arr = np.frombuffer(raw_data, dtype=np.dtype(np_dtype).newbyteorder("<")).copy()
    elif float_vals:
        arr = np.asarray(float_vals, dtype=np_dtype)
    elif int64_vals:
        arr = np.asarray(int64_vals, dtype=np_dtype)
    elif int32_vals:
        arr = np.asarray(int32_vals, dtype=np_dtype)
    elif double_vals:
        arr = np.asarray(double_vals, dtype=np_dtype)
    else:
        arr = np.empty(shape, dtype=np_dtype)
    return name, arr.reshape(shape)


def _parse_value_info(data: memoryview) -> _PortInfo:
    name = ""
    elem_type = 0
    shape: list[Any] = []
    for field_num, wire_type, val in _iter_fields(data):
        if field_num == 1 and wire_type == 2:
            name = bytes(val).decode("utf-8")
        elif field_num == 2 and wire_type == 2:  # TypeProto
            for tf, tw, tv in _iter_fields(val):
                if tf == 1 and tw == 2:  # tensor_type
                    for ttf, ttw, ttv in _iter_fields(tv):
                        if ttf == 1:
                            elem_type = int(ttv)
                        elif ttf == 2 and ttw == 2:  # shape
                            for sf, sw, sv in _iter_fields(ttv):
                                if sf == 1 and sw == 2:  # dim
                                    dim_val: Any = None
                                    for df, dw, dv in _iter_fields(sv):
                                        if df == 1:
                                            dim_val = _to_signed_int64(dv)
                                        elif df == 2 and dw == 2:
                                            dim_val = bytes(dv).decode("utf-8")
                                    shape.append(dim_val)
    type_str = _ONNX_DTYPE_MAP.get(elem_type, (None, f"tensor(type_{elem_type})"))[1]
    return _PortInfo(name=name, type=type_str, shape=shape)


def _parse_attribute(data: memoryview) -> tuple[str, Any]:
    name = ""
    attr_type = 0
    f_val: float | None = None
    i_val: int | None = None
    s_val: bytes | None = None
    t_val: np.ndarray | None = None
    floats_val: list[float] = []
    ints_val: list[int] = []

    for field_num, wire_type, val in _iter_fields(data):
        if field_num == 1 and wire_type == 2:
            name = bytes(val).decode("utf-8")
        elif field_num == 2 and wire_type == 5:
            f_val = struct.unpack("<f", val)[0]
        elif field_num == 3 and wire_type == 0:
            i_val = _to_signed_int64(val)
        elif field_num == 4 and wire_type == 2:
            s_val = bytes(val)
        elif field_num == 5 and wire_type == 2:
            _, t_val = _parse_tensor(val)
        elif field_num == 7:
            if wire_type == 2:
                floats_val.extend(np.frombuffer(val, dtype="<f4").tolist())
            else:
                floats_val.append(struct.unpack("<f", val)[0])
        elif field_num == 8:
            if wire_type == 2:
                ints_val.extend(_decode_packed_varints(val))
            else:
                ints_val.append(_to_signed_int64(val))
        elif field_num == 20 and wire_type == 0:
            attr_type = int(val)

    if attr_type == 1 or (attr_type == 0 and f_val is not None):
        return name, float(f_val or 0.0)
    if attr_type == 2 or (attr_type == 0 and i_val is not None):
        return name, int(i_val or 0)
    if attr_type == 3 or (attr_type == 0 and s_val is not None):
        return name, (s_val or b"").decode("utf-8", errors="replace")
    if attr_type == 4 or (attr_type == 0 and t_val is not None):
        return name, t_val
    if attr_type == 6 or floats_val:
        return name, floats_val
    if attr_type == 7 or ints_val:
        return name, ints_val
    return name, None


def _parse_node(data: memoryview) -> dict[str, Any]:
    inputs: list[str] = []
    outputs: list[str] = []
    op_type = ""
    attrs: dict[str, Any] = {}
    for field_num, wire_type, val in _iter_fields(data):
        if field_num == 1 and wire_type == 2:
            inputs.append(bytes(val).decode("utf-8"))
        elif field_num == 2 and wire_type == 2:
            outputs.append(bytes(val).decode("utf-8"))
        elif field_num == 4 and wire_type == 2:
            op_type = bytes(val).decode("utf-8")
        elif field_num == 5 and wire_type == 2:
            k, v = _parse_attribute(val)
            attrs[k] = v
    return {"op_type": op_type, "inputs": inputs, "outputs": outputs, "attrs": attrs}


def _parse_model(model_bytes: bytes) -> dict[str, Any]:
    graph_view: memoryview | None = None
    for field_num, wire_type, val in _iter_fields(memoryview(model_bytes)):
        if field_num == 7 and wire_type == 2:
            graph_view = val
            break
    if graph_view is None:
        raise ValueError("ONNX ModelProto missing GraphProto")

    nodes: list[dict[str, Any]] = []
    initializers: dict[str, np.ndarray] = {}
    raw_inputs: list[_PortInfo] = []
    outputs: list[_PortInfo] = []

    for field_num, wire_type, val in _iter_fields(graph_view):
        if field_num == 1 and wire_type == 2:
            nodes.append(_parse_node(val))
        elif field_num == 5 and wire_type == 2:
            tname, arr = _parse_tensor(val)
            initializers[tname] = arr
        elif field_num == 11 and wire_type == 2:
            raw_inputs.append(_parse_value_info(val))
        elif field_num == 12 and wire_type == 2:
            outputs.append(_parse_value_info(val))

    # ONNX older exports may also list initializers in graph.input; filter them out.
    inputs = [port for port in raw_inputs if port.name not in initializers]
    for node in nodes:
        op = node["op_type"]
        if op not in SUPPORTED_ONNX_OPS:
            raise UnsupportedOnnxFallbackError(
                f"ONNX operator '{op}' is not supported by pure-NumPy fallback; install onnxruntime.",
                unsupported_op=op,
            )
    return {
        "nodes": nodes,
        "initializers": initializers,
        "inputs": inputs,
        "outputs": outputs,
    }


# ---- Pure-NumPy operator execution -----------------------------------------


def _eval_node(node: dict[str, Any], env: dict[str, np.ndarray]) -> np.ndarray:
    op = node["op_type"]
    in_names = node["inputs"]
    attrs = node["attrs"]
    args = [env[name] if name else None for name in in_names]

    if op == "Constant":
        if "value" in attrs and isinstance(attrs["value"], np.ndarray):
            return attrs["value"]
        if "value_float" in attrs:
            return np.array(attrs["value_float"], dtype=np.float32)
        if "value_int" in attrs:
            return np.array(attrs["value_int"], dtype=np.int64)
        if "value_floats" in attrs:
            return np.asarray(attrs["value_floats"], dtype=np.float32)
        if "value_ints" in attrs:
            return np.asarray(attrs["value_ints"], dtype=np.int64)
        raise UnsupportedOnnxFallbackError("Constant node without supported value attribute", unsupported_op=op)
    if op == "Identity":
        return args[0]
    if op == "Gemm":
        a, b = args[0], args[1]
        c = args[2] if len(args) > 2 else None
        if attrs.get("transA", 0):
            a = a.T
        if attrs.get("transB", 0):
            b = b.T
        alpha = np.float32(attrs.get("alpha", 1.0)) if a.dtype == np.float32 else attrs.get("alpha", 1.0)
        beta = np.float32(attrs.get("beta", 1.0)) if a.dtype == np.float32 else attrs.get("beta", 1.0)
        out = alpha * np.matmul(a, b)
        if c is not None:
            out = out + beta * c
        return out
    if op == "MatMul":
        return np.matmul(args[0], args[1])
    if op == "Add":
        return np.add(args[0], args[1])
    if op == "Sub":
        return np.subtract(args[0], args[1])
    if op == "Mul":
        return np.multiply(args[0], args[1])
    if op == "Div":
        a, b = args[0], args[1]
        if np.issubdtype(a.dtype, np.integer) and np.issubdtype(b.dtype, np.integer):
            return np.trunc(a / b).astype(a.dtype)
        return np.divide(a, b)
    if op == "Neg":
        return np.negative(args[0])
    if op == "Abs":
        return np.abs(args[0])
    if op == "Sqrt":
        return np.sqrt(args[0])
    if op == "Exp":
        return np.exp(args[0])
    if op == "Floor":
        return np.floor(args[0])
    if op == "Ceil":
        return np.ceil(args[0])
    if op == "Min":
        out = args[0]
        for extra in args[1:]:
            out = np.minimum(out, extra)
        return out
    if op == "Max":
        out = args[0]
        for extra in args[1:]:
            out = np.maximum(out, extra)
        return out
    if op == "Clip":
        x = args[0]
        min_v = args[1] if len(args) > 1 and args[1] is not None else attrs.get("min")
        max_v = args[2] if len(args) > 2 and args[2] is not None else attrs.get("max")
        out = x
        if min_v is not None:
            out = np.maximum(out, min_v)
        if max_v is not None:
            out = np.minimum(out, max_v)
        return out.astype(x.dtype, copy=False)
    if op == "Tanh":
        return np.tanh(args[0])
    if op == "Relu":
        return np.maximum(args[0], np.zeros((), dtype=args[0].dtype))
    if op == "LeakyRelu":
        alpha = np.asarray(attrs.get("alpha", 0.01), dtype=args[0].dtype)
        return np.where(args[0] >= 0, args[0], alpha * args[0])
    if op == "Elu":
        alpha = np.asarray(attrs.get("alpha", 1.0), dtype=args[0].dtype)
        return np.where(args[0] >= 0, args[0], alpha * (np.exp(np.minimum(args[0], 0)) - 1))
    if op == "Sigmoid":
        return (1.0 / (1.0 + np.exp(-args[0]))).astype(args[0].dtype, copy=False)
    if op == "Sin":
        return np.sin(args[0])
    if op == "Cos":
        return np.cos(args[0])
    if op == "Acos":
        return np.arccos(args[0])
    if op == "Asin":
        return np.arcsin(args[0])
    if op == "Atan":
        return np.arctan(args[0])
    if op == "Less":
        return np.less(args[0], args[1])
    if op == "LessOrEqual":
        return np.less_equal(args[0], args[1])
    if op == "Greater":
        return np.greater(args[0], args[1])
    if op == "GreaterOrEqual":
        return np.greater_equal(args[0], args[1])
    if op == "Equal":
        return np.equal(args[0], args[1])
    if op == "Where":
        return np.where(args[0], args[1], args[2])
    if op == "Cast":
        to_code = int(attrs.get("to", 1))
        if to_code not in _ONNX_DTYPE_MAP:
            raise UnsupportedOnnxFallbackError(f"Unsupported Cast target type {to_code}", unsupported_op=op)
        return args[0].astype(_ONNX_DTYPE_MAP[to_code][0])
    if op == "Gather":
        axis = int(attrs.get("axis", 0))
        return np.take(args[0], args[1].astype(np.int64), axis=axis)
    if op == "Unsqueeze":
        axes = (
            [int(a) for a in np.ravel(args[1]).tolist()]
            if len(args) > 1 and args[1] is not None
            else [int(a) for a in (attrs.get("axes") or [])]
        )
        out = args[0]
        rank = out.ndim + len(axes)
        norm_axes = sorted(a + rank if a < 0 else a for a in axes)
        for ax in norm_axes:
            out = np.expand_dims(out, axis=ax)
        return out
    if op == "Squeeze":
        axes = (
            [int(a) for a in np.ravel(args[1]).tolist()]
            if len(args) > 1 and args[1] is not None
            else [int(a) for a in (attrs.get("axes") or [])]
        )
        return np.squeeze(args[0], axis=tuple(axes)) if axes else np.squeeze(args[0])
    if op == "Reshape":
        target_shape = [int(d) for d in np.ravel(args[1]).tolist()]
        resolved = [
            args[0].shape[idx] if dim == 0 and idx < args[0].ndim else dim
            for idx, dim in enumerate(target_shape)
        ]
        return np.reshape(args[0], resolved)
    if op == "Transpose":
        perm = attrs.get("perm")
        return np.transpose(args[0], axes=perm) if perm is not None else np.transpose(args[0])
    if op == "Flatten":
        axis = int(attrs.get("axis", 1))
        x = args[0]
        if axis < 0:
            axis += x.ndim
        d0 = int(np.prod(x.shape[:axis])) if axis > 0 else 1
        d1 = int(np.prod(x.shape[axis:])) if axis < x.ndim else 1
        return x.reshape((d0, d1))
    if op == "Concat":
        axis = int(attrs.get("axis", 0))
        return np.concatenate(args, axis=axis)
    if op == "Shape":
        return np.asarray(args[0].shape, dtype=np.int64)
    if op == "Slice":
        x = args[0]
        if len(args) >= 3:
            starts = [int(v) for v in np.ravel(args[1]).tolist()]
            ends = [int(v) for v in np.ravel(args[2]).tolist()]
            axes = (
                [int(v) for v in np.ravel(args[3]).tolist()]
                if len(args) > 3 and args[3] is not None
                else list(range(len(starts)))
            )
            steps = (
                [int(v) for v in np.ravel(args[4]).tolist()]
                if len(args) > 4 and args[4] is not None
                else [1] * len(starts)
            )
        else:
            starts = [int(v) for v in (attrs.get("starts") or [])]
            ends = [int(v) for v in (attrs.get("ends") or [])]
            axes = [int(v) for v in (attrs.get("axes") or range(len(starts)))]
            steps = [1] * len(starts)
        slices = [slice(None)] * x.ndim
        for st, en, ax, step in zip(starts, ends, axes, steps):
            norm_ax = ax + x.ndim if ax < 0 else ax
            slices[norm_ax] = slice(st, en, step)
        return x[tuple(slices)]
    raise UnsupportedOnnxFallbackError(f"Unsupported ONNX op '{op}'", unsupported_op=op)


class NumpyOnnxSession:
    """Drop-in subset of ``onnxruntime.InferenceSession`` backed purely by NumPy."""

    inference_backend = "numpy-mlp-onnx"
    provider = "NumPyCPUFallback"

    def __init__(self, model_bytes: bytes):
        parsed = _parse_model(model_bytes)
        self._nodes = parsed["nodes"]
        self._initializers = parsed["initializers"]
        self._inputs = parsed["inputs"]
        self._outputs = parsed["outputs"]
        self.ops = sorted({n["op_type"] for n in self._nodes})

    def get_inputs(self) -> list[_PortInfo]:
        return list(self._inputs)

    def get_outputs(self) -> list[_PortInfo]:
        return list(self._outputs)

    def run(self, output_names: list[str] | None, input_feed: dict[str, np.ndarray]) -> list[np.ndarray]:
        env: dict[str, np.ndarray] = dict(self._initializers)
        for name, val in input_feed.items():
            env[name] = np.asarray(val)
        for node in self._nodes:
            res = _eval_node(node, env)
            outs = node["outputs"]
            if len(outs) != 1:
                raise UnsupportedOnnxFallbackError(
                    f"Multi-output node '{node['op_type']}' is not supported",
                    unsupported_op=node["op_type"],
                )
            env[outs[0]] = res
        wanted = output_names if output_names is not None else [o.name for o in self._outputs]
        return [env[name] for name in wanted]
