#!/bin/bash
set -euo pipefail
umask 077
export LC_ALL=C
finish() {
  result=$?
  if [ "$result" -ne 0 ]; then printf '\n安装未完成，请查看上方提示。\n'; fi
  if [ -t 0 ]; then printf '\n按回车关闭窗口。 '; IFS= read -r answer || true; fi
}
trap finish EXIT
root="$(cd "$(dirname "$0")" && pwd)"
runtime="$root/mcp/runtime"
node_path="$runtime/node"
if [ ! -f "$runtime/provenance.json" ]; then
  if [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ] &&
    [ "$(/usr/bin/uname -m)" != arm64 ]; then
    if [ -f "$root/setup-macos.command" ]; then
      printf '检测到 Intel Mac，正在切换为自动准备 Intel (x64) 校验版 Node.js 运行时…\n'
      exec /bin/bash "$root/setup-macos.command" "$@"
    fi
    printf '此通用安装包的内置 macOS 运行时适用于 Apple 芯片 Mac。\n' >&2
    exit 1
  fi
  runtime="$runtime/darwin-arm64"
fi
expected="$(/usr/bin/plutil -extract binarySha256 raw -o - "$runtime/provenance.json")"
if ! [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || [ ! -f "$node_path" ] || [ -L "$node_path" ] ||
  [ "$(/usr/bin/shasum -a 256 "$node_path" | /usr/bin/awk '{print $1}')" != "$expected" ]; then
  printf 'Node 文件校验失败。请重新解压官方安装包。\n' >&2
  exit 1
fi
"$node_path" "$root/setup-studio.mjs" "$@"
