#!/usr/bin/env bash
# Zero-friction local quickstart for brand-new macOS / Linux machines.
#
# Automatically locates or prepares a SHA-256 verified Node.js 24.15.0 LTS
# runtime in user-private cache (no sudo, no global Node mutation), installs
# npm dependencies if missing, creates .env from .env.example without
# overwriting existing config, and starts the isolated Sim2Real demo stack.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_VERSION="24.15.0"
CHECK_ONLY=0
OPEN_BROWSER=1
EXPLICIT_PORT=""

usage() {
  cat <<'EOF'
用法: ./scripts/quickstart.sh [选项]

新电脑零门槛体验入口：自动准备经过 SHA-256 校验的 Node.js 24.15.0（不改系统全局 Node、无需 sudo）、
自动补齐 .env 与 node_modules，并启动隔离的本地 Sim2Real 体验栈（Web + Mock Worker + 只读 BoardAgent）。

选项:
  --check        仅检查并准备好 Node、.env 和 node_modules 后退出，不常驻启动服务
  --no-open      启动体验栈但不自动打开浏览器
  --port <PORT>  指定 Web 控制台端口（未指定时默认 18102，若被占用自动换空闲端口）
  -h, --help     显示帮助信息
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check)
      CHECK_ONLY=1
      shift
      ;;
    --no-open)
      OPEN_BROWSER=0
      shift
      ;;
    --port)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf '错误: --port 需要指定端口号。\n' >&2
        exit 2
      fi
      EXPLICIT_PORT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf '未知参数: %s（使用 --help 查看用法）\n' "$1" >&2
      exit 2
      ;;
  esac
done

compatible_node() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] && [ ! -d "$bin" ] || return 1
  "$bin" -e 'const v=process.versions.node.match(/\d+/g).map(Number);process.exit((v[0]===22&&(v[1]>22||(v[1]===22&&v[2]>=2)))||(v[0]===24&&v[1]>=15)||v[0]>=26?0:1)' >/dev/null 2>&1
}

detect_target() {
  local os_name arch_name
  os_name="$(uname -s)"
  arch_name="$(uname -m)"
  case "$os_name:$arch_name" in
    Darwin:arm64) printf 'darwin-arm64' ;;
    Darwin:x86_64) printf 'darwin-x64' ;;
    Linux:aarch64|Linux:arm64) printf 'linux-arm64' ;;
    Linux:x86_64|Linux:amd64) printf 'linux-x64' ;;
    *)
      printf '暂不支持自动下载此平台运行环境 (%s/%s)，请手动安装 Node 22.22.2+ 或 24.15.0+。\n' "$os_name" "$arch_name" >&2
      return 1
      ;;
  esac
}

expected_sha256_for_target() {
  case "$1" in
    darwin-arm64) printf '372331b969779ab5d15b949884fc6eaf88d5afe87bde8ba881d6400b9100ffc4' ;;
    darwin-x64)   printf 'ffd5ee293467927f3ee731a553eb88fd1f48cf74eebc2d74a6babe4af228673b' ;;
    linux-arm64)  printf '73afc234d558c24919875f51c2d1ea002a2ada4ea6f83601a383869fefa64eed' ;;
    linux-x64)    printf '44836872d9aec49f1e6b52a9a922872db9a2b02d235a616a5681b6a85fec8d89' ;;
    *) return 1 ;;
  esac
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    printf '缺少 shasum / sha256sum，无法校验 Node 下载摘要。\n' >&2
    return 1
  fi
}

find_existing_compatible_node() {
  local target="$1"
  local cache_base="${RDK_PLUGIN_RUNTIME_CACHE:-$HOME/.config/rdk-robot-learning-platform/runtimes}"
  local folder="node-v${NODE_VERSION}-${target}"
  local candidates=()
  local current_node
  current_node="$(command -v node || true)"
  if [ -n "$current_node" ]; then candidates+=("$current_node"); fi
  candidates+=(
    "$cache_base/v${NODE_VERSION}/${target}/${folder}/bin/node"
    "/opt/homebrew/opt/node@24/bin/node"
    "/opt/homebrew/opt/node@22/bin/node"
    "/usr/local/opt/node@24/bin/node"
    "/usr/local/opt/node@22/bin/node"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "$HOME/.volta/bin/node"
    "$HOME/.asdf/shims/node"
  )
  local cand
  for cand in "${candidates[@]}"; do
    if compatible_node "$cand"; then
      printf '%s' "$cand"
      return 0
    fi
  done
  for base in "$HOME/.nvm/versions/node" "$HOME/.fnm/node-versions"; do
    if [ -d "$base" ]; then
      while IFS= read -r cand; do
        if compatible_node "$cand"; then
          printf '%s' "$cand"
          return 0
        fi
      done < <(find "$base" -maxdepth 4 -type f -name node 2>/dev/null | sort -r)
    fi
  done
  return 1
}

download_verified_node() {
  local target="$1"
  local expected url folder cache_base cache_dir dest temp_dir actual available_kib
  expected="$(expected_sha256_for_target "$target")"
  folder="node-v${NODE_VERSION}-${target}"
  url="https://nodejs.org/dist/v${NODE_VERSION}/${folder}.tar.gz"
  cache_base="${RDK_PLUGIN_RUNTIME_CACHE:-$HOME/.config/rdk-robot-learning-platform/runtimes}"
  cache_dir="$cache_base/v${NODE_VERSION}/${target}"
  dest="$cache_dir/$folder"

  mkdir -p "$cache_dir"
  available_kib="$(df -Pk "$cache_dir" | awk 'NR==2 {print $4}')"
  case "$available_kib" in
    ''|*[!0-9]*)
      printf '无法确认磁盘可用空间，未开始下载。\n' >&2
      return 1
      ;;
  esac
  if [ "$available_kib" -lt 262144 ]; then
    printf '磁盘空间不足：首次准备 Node 运行环境至少需要 256MB 可用空间。\n' >&2
    return 1
  fi

  temp_dir="$(mktemp -d "$cache_dir/.download.XXXXXX")"
  trap 'if [ -n "${temp_dir:-}" ] && [ -d "${temp_dir:-}" ]; then rm -rf "$temp_dir"; fi' RETURN
  printf '[quickstart] 正在自动准备经过 SHA-256 校验的 Node.js %s (%s)…\n' "$NODE_VERSION" "$target"
  local downloaded=0 attempt
  for attempt in 1 2 3; do
    if curl --fail --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 15 --max-time 180 --continue-at - "$url" -o "$temp_dir/node.tar.gz"; then
      downloaded=1
      break
    fi
    if [ "$attempt" -lt 3 ]; then
      printf '[quickstart] 下载中断，保留已下载部分重试（第 %s/3 次）…\n' "$((attempt + 1))"
    fi
  done
  if [ "$downloaded" -ne 1 ]; then
    printf '[quickstart] Node 下载未完成，请检查网络或代理设置后重试。\n' >&2
    return 1
  fi
  actual="$(sha256_file "$temp_dir/node.tar.gz")"
  if [ "$actual" != "$expected" ]; then
    printf '[quickstart] SHA-256 校验不一致，已拒绝安装（期望 %s，实测 %s）。\n' "$expected" "$actual" >&2
    return 1
  fi
  tar -xzf "$temp_dir/node.tar.gz" -C "$temp_dir"
  if [ -L "$dest" ]; then
    printf '[quickstart] 目标缓存路径为符号链接，已拒绝覆盖：%s\n' "$dest" >&2
    return 1
  fi
  if [ -e "$dest" ]; then
    rm -rf "$dest"
  fi
  mv "$temp_dir/$folder" "$dest"
  printf '%s' "$dest/bin/node"
}

TARGET="$(detect_target)"
NODE_BIN="$(find_existing_compatible_node "$TARGET" || true)"
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(download_verified_node "$TARGET")"
fi
NODE_DIR="$(dirname "$NODE_BIN")"
export PATH="$NODE_DIR:$PATH"

printf '[quickstart] 使用兼容 Node: %s (%s)\n' "$("$NODE_BIN" --version)" "$NODE_BIN"

cd "$ROOT"
if [ ! -f "$ROOT/.env" ] && [ -f "$ROOT/.env.example" ]; then
  cp "$ROOT/.env.example" "$ROOT/.env"
  printf '[quickstart] 已从 .env.example 创建 .env（后续不会覆盖）。\n'
fi

if [ ! -d "$ROOT/node_modules" ]; then
  printf '[quickstart] 首次安装 npm 依赖（npm ci）…\n'
  "$NODE_DIR/npm" ci
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  printf '[quickstart] 环境已就绪！运行 ./scripts/quickstart.sh 即可一键启动体验工作台。\n'
  exit 0
fi

DEMO_ARGS=()
if [ "$OPEN_BROWSER" -eq 1 ]; then
  DEMO_ARGS+=(--open)
fi
if [ -n "$EXPLICIT_PORT" ]; then
  DEMO_ARGS+=(--port "$EXPLICIT_PORT")
fi

if [ "${#DEMO_ARGS[@]}" -gt 0 ]; then
  exec "$NODE_BIN" "$ROOT/scripts/demo-sim2real.mjs" "${DEMO_ARGS[@]}"
else
  exec "$NODE_BIN" "$ROOT/scripts/demo-sim2real.mjs"
fi
