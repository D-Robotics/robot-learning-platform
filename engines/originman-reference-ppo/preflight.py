"""Verify the selected reference-tracking Worker without training or saving a Run."""

import importlib
import importlib.util
import json
import os
from datetime import datetime, timezone
from pathlib import Path


def inspect(device):
    checks = []
    modules = {}

    def check(name, callback, available=True):
        status = "unverified"
        if available:
            try:
                callback()
                status = "passed"
            except (Exception, SystemExit):
                status = "blocked"
        checks.append({"id": name, "status": status})
        return status == "passed"

    for name in ("numpy", "mujoco", "torch", "stable_baselines3", "gymnasium"):
        check("dependency-" + name, lambda: modules.update({name: importlib.import_module(name)}))

    def load_adapter():
        adapter_file = Path(__file__).resolve().with_name("adapter.py")
        spec = importlib.util.spec_from_file_location("rdk_reference_probe_adapter", adapter_file)
        adapter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(adapter)
        modules["adapter"] = adapter

    check("training-entrypoint", load_adapter, len(modules) == 5)
    adapter = modules.get("adapter")
    bundle = Path(os.environ.get("RDK_ORIGINMAN_DANCE_BUNDLE_DIR", ""))

    def training_config():
        if len(adapter.JOINTS) != 20 or adapter.HZ != 50 or adapter.CONTRACT not in adapter.OBSERVATIONS:
            raise ValueError("unsupported training profile")
        adapter.validate_bundle(bundle)

    config_ready = check("training-config", training_config, adapter is not None)

    def scene_contract():
        env = adapter.OriginManEnv(bundle / "model" / "scene.xml")
        observation = env.reset(seed=0)
        if env.model.nu != 20 or env.model.njnt != 21 or not modules["numpy"].isfinite(observation).all():
            raise ValueError("invalid OriginMan scene or initial observation")

    check("scene-contract", scene_contract, config_ready)

    def training_device():
        result = (modules["torch"].ones(1, device=device) + 1).cpu().item()
        if result != 2:
            raise ValueError("training device allocation failed")

    check("training-device", training_device, "torch" in modules)
    return {
        "schemaVersion": 1,
        "engine": "originman-reference-ppo",
        "taskId": "originman-reference-track",
        "device": device,
        "checkedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "trainingPerformed": False,
        "checks": checks,
    }


if __name__ == "__main__":
    selected_device = os.environ.get("RDK_ORIGINMAN_PREFLIGHT_DEVICE")
    if selected_device not in ("cpu", "cuda"):
        raise SystemExit("Select cpu or cuda for the reference-tracking preflight.")
    print(json.dumps(inspect(selected_device)))
