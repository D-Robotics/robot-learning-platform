#!/usr/bin/env bash
set -euo pipefail

# Workshop edge bridge.
#
# The platform runs in the cloud (training, ledger, artifacts, MCP), while the
# board sits on the classroom LAN where only the instructor laptop can reach it.
# This script dials out from the laptop to the platform and keeps a loopback
# reverse SSH tunnel open to the board's sshd — no inbound firewall rule needed.
#
# After the tunnel is up, register and check the device from any MCP client:
#
#   rdk_device_connect {"host":"127.0.0.1","port":2299,"username":"root",
#                       "label":"Workshop X5"}
#   rdk_board_health   {"deviceId":"<returned deviceId>"}
#
# Usage:
#   ./examples/workshop-edge-bridge.sh --board <board-lan-ip> --platform <user@platform-host>
#   ./examples/workshop-edge-bridge.sh ... --provision-key --background
#   ./examples/workshop-edge-bridge.sh --stop --remote-port 2299

usage() {
  cat <<'EOF'
Usage: workshop-edge-bridge.sh --board <ip> --platform <user@host> [options]

Expose one classroom LAN board's SSH to a cloud platform via a reverse tunnel.

Options:
  --board <ip>            Board LAN address reachable from this laptop (required)
  --platform <user@host>  Platform SSH target this laptop can log into (required)
  --remote-port <port>    Loopback port to bind on the platform (default 2299)
  --board-user <user>     SSH user on the board (default root)
  --board-port <port>     sshd port on the board (default 22)
  --provision-key         Install the platform's device public key on the board
  --background            Detach after the first tunnel is established
  --stop                  Stop a background tunnel bound to --remote-port
  --help                  Show this help
EOF
}

board="${RDK_WORKSHOP_BOARD:-}"
platform="${RDK_WORKSHOP_PLATFORM:-}"
remote_port="${RDK_WORKSHOP_REMOTE_PORT:-2299}"
board_user="${RDK_WORKSHOP_BOARD_USER:-root}"
board_port="${RDK_WORKSHOP_BOARD_PORT:-22}"
provision_key=0
background=0
stop=0

while (($# > 0)); do
  case "$1" in
    --board) board="${2:?--board needs a value}"; shift 2 ;;
    --platform) platform="${2:?--platform needs a value}"; shift 2 ;;
    --remote-port) remote_port="${2:?--remote-port needs a value}"; shift 2 ;;
    --board-user) board_user="${2:?--board-user needs a value}"; shift 2 ;;
    --board-port) board_port="${2:?--board-port needs a value}"; shift 2 ;;
    --provision-key) provision_key=1; shift ;;
    --background) background=1; shift ;;
    --stop) stop=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! [[ "$remote_port" =~ ^[0-9]+$ ]] || ((remote_port < 1024 || remote_port > 65535)); then
  echo '--remote-port must be an integer between 1024 and 65535' >&2
  exit 2
fi

state_dir="${HOME}/.rdk-workshop-edge"
pid_file="${state_dir}/bridge-${remote_port}.pid"
log_file="${state_dir}/bridge-${remote_port}.log"

if ((stop)); then
  if [[ -f "$pid_file" ]]; then
    pid="$(cat "$pid_file")"
    pkill -P "$pid" 2>/dev/null || true
    if kill "$pid" 2>/dev/null; then
      echo "stopped edge bridge pid ${pid} (remote port ${remote_port})"
    else
      echo "edge bridge pid ${pid} was not running; removing stale state" >&2
    fi
    rm -f "$pid_file"
  else
    echo "no background edge bridge recorded for remote port ${remote_port}" >&2
  fi
  exit 0
fi

if [[ -z "$board" || -z "$platform" ]]; then
  echo 'both --board and --platform are required (see --help)' >&2
  exit 2
fi
if [[ "$platform" != *@* ]]; then
  echo '--platform must be a user@host SSH target' >&2
  exit 2
fi

board_target="${board_user}@${board}"
ssh_base=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new)

echo "checking board ${board_target}:${board_port} from this laptop ..."
if ! ssh "${ssh_base[@]}" -p "$board_port" "$board_target" true; then
  echo "cannot SSH to the board; configure key-based access first" >&2
  exit 3
fi

if ((provision_key)); then
  echo "installing the platform device key on ${board_target} ..."
  platform_pub="$(ssh "${ssh_base[@]}" "$platform" 'cat /root/.ssh/id_ed25519.pub')"
  if [[ -z "$platform_pub" ]]; then
    echo 'the platform has no /root/.ssh/id_ed25519.pub; run the deploy once to create it' >&2
    exit 4
  fi
  printf '%s\n' "$platform_pub" | ssh "${ssh_base[@]}" -p "$board_port" "$board_target" \
    'umask 077; mkdir -p /root/.ssh; touch /root/.ssh/authorized_keys; cat >> /root/.ssh/authorized_keys'
fi

echo "checking platform ${platform} ..."
if ! ssh "${ssh_base[@]}" "$platform" true; then
  echo 'cannot SSH to the platform' >&2
  exit 3
fi

run_tunnel() {
  while true; do
    ssh -N \
      -o BatchMode=yes \
      -o ExitOnForwardFailure=yes \
      -o ServerAliveInterval=15 \
      -o ServerAliveCountMax=4 \
      -o TCPKeepAlive=yes \
      -o StrictHostKeyChecking=accept-new \
      -R "127.0.0.1:${remote_port}:${board}:${board_port}" \
      "$platform" || true
    echo "[$(date '+%Y-%m-%dT%H:%M:%S')] tunnel dropped; retrying in 5s" >&2
    sleep 5
  done
}

if ((background)); then
  mkdir -p "$state_dir"
  if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "edge bridge already running (pid $(cat "$pid_file")); use --stop first" >&2
    exit 5
  fi
  nohup bash -c "$(declare -f run_tunnel); $(declare -p board platform remote_port board_port); run_tunnel" \
    >>"$log_file" 2>&1 &
  echo $! >"$pid_file"
  sleep 2
  if ! kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "background bridge exited early; see ${log_file}" >&2
    exit 6
  fi
  echo "edge bridge running in background (pid $(cat "$pid_file"), log ${log_file})"
  exit 0
fi

echo "edge bridge up: platform 127.0.0.1:${remote_port} -> ${board_target}:${board_port}"
echo 'register it once from the MCP client:'
echo "  rdk_device_connect {host: \"127.0.0.1\", port: ${remote_port}, username: \"${board_user}\", label: \"Workshop board\"}"
echo 'press Ctrl-C to close the tunnel'
trap 'exit 0' INT TERM
run_tunnel
