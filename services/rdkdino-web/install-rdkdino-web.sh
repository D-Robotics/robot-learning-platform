#!/usr/bin/env bash
# Install or upgrade the RDKDino MuJoCo physics service on the host station.
#
#   sudo ./install-rdkdino-web.sh
#
# Requirements:
#   - Python 3.12 with venv support (`python3.12 -m venv`), e.g. deadsnakes on
#     Ubuntu 22.04 (`add-apt-repository ppa:deadsnakes/ppa && apt install python3.12 python3.12-venv`).
#   - The upstream HiWonder/rdkdino_rl checkout (scripts/infer_policy.py,
#     teachers/walking.onnx, mujoco/scene.xml) at /opt/rdkdino_rl or
#     RDK_RDKDINO_RL_DIR.
#
# Environment overrides:
#   RDK_RDKDINO_WEB_DIR      install root              (default /opt/rdkdino-web)
#   RDK_RDKDINO_RL_DIR       upstream checkout         (default /opt/rdkdino_rl)
#   RDK_RDKDINO_WEB_PYTHON   interpreter for the venv  (default python3.12)
#   RDK_RDKDINO_WEB_USER     service account           (default rdkdino)
#   RDK_RDKDINO_WEB_TORCH_INDEX   CPU wheel index      (default https://download.pytorch.org/whl/cpu)
#   RDK_RDKDINO_WEB_BAM      pip requirement for BAM   (default the pinned git commit)
#   RDK_RDKDINO_WEB_BAM_WHEEL     local wheel path for BAM instead of pip fetching git
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${RDK_RDKDINO_WEB_DIR:-/opt/rdkdino-web}"
UPSTREAM_DIR="${RDK_RDKDINO_RL_DIR:-/opt/rdkdino_rl}"
PYTHON_BIN="${RDK_RDKDINO_WEB_PYTHON:-python3.12}"
SERVICE_USER="${RDK_RDKDINO_WEB_USER:-rdkdino}"
TORCH_INDEX="${RDK_RDKDINO_WEB_TORCH_INDEX:-https://download.pytorch.org/whl/cpu}"
BAM_REQUIREMENT="${RDK_RDKDINO_WEB_BAM:-better-actuator-models @ git+https://github.com/Rhoban/bam.git@62bd8ce12154340be97e06f7f41a0ca8f116d967}"

if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  echo "error: $PYTHON_BIN not found; install Python 3.12 first" >&2
  exit 1
fi

for required in scripts/infer_policy.py teachers/walking.onnx; do
  if [ ! -e "$UPSTREAM_DIR/$required" ] && [ ! -e "$UPSTREAM_DIR/src/mjlab_microduck/rdk_dino/$required" ]; then
    echo "error: upstream checkout at $UPSTREAM_DIR is missing $required" >&2
    exit 1
  fi
done

echo "==> creating venv at $APP_DIR/venv ($("$PYTHON_BIN" --version))"
"$PYTHON_BIN" -m venv "$APP_DIR/venv"
"$APP_DIR/venv/bin/python" -m pip install --quiet --upgrade pip wheel

echo "==> installing runtime requirements"
"$APP_DIR/venv/bin/python" -m pip install --quiet -r "$SOURCE_DIR/requirements.txt"

echo "==> installing CPU PyTorch from $TORCH_INDEX"
"$APP_DIR/venv/bin/python" -m pip install --quiet --index-url "$TORCH_INDEX" "torch==2.9.1"

echo "==> installing Better Actuator Models"
if [ -n "${RDK_RDKDINO_WEB_BAM_WHEEL:-}" ]; then
  "$APP_DIR/venv/bin/python" -m pip install --quiet --no-deps "$RDK_RDKDINO_WEB_BAM_WHEEL"
else
  "$APP_DIR/venv/bin/python" -m pip install --quiet --no-deps "$BAM_REQUIREMENT"
fi

echo "==> installing application code"
install -d -m 0755 "$APP_DIR/current"
install -m 0644 "$SOURCE_DIR/app.py" "$APP_DIR/current/app.py"

echo "==> preparing recovery policy directory (drop standup-supine.onnx here)"
install -d -m 0755 "$APP_DIR/policies"

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  echo "==> creating service user $SERVICE_USER"
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

echo "==> installing systemd unit"
install -m 0644 "$SOURCE_DIR/rdkdino-web.service" /etc/systemd/system/rdkdino-web.service
systemctl daemon-reload
systemctl enable rdkdino-web.service >/dev/null
systemctl restart rdkdino-web.service

echo "==> waiting for health check"
for _ in $(seq 1 30); do
  if curl -fsS -m 2 http://127.0.0.1:18103/healthz >/tmp/rdkdino-web-healthz.json 2>/dev/null; then
    if grep -q '"available":true' /tmp/rdkdino-web-healthz.json; then
      echo "rdkdino-web is up: $(cat /tmp/rdkdino-web-healthz.json)"
      exit 0
    fi
  fi
  sleep 1
done

echo "error: rdkdino-web did not become healthy; last response:" >&2
cat /tmp/rdkdino-web-healthz.json >&2 || true
journalctl -u rdkdino-web.service -n 30 --no-pager >&2 || true
exit 1
