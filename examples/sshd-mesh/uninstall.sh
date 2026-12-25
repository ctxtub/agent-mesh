#!/bin/sh
# uninstall.sh —— 停用并删除 Mesh 专用 sshd 实例。可重复执行。
# 只拆服务和它的配置；授权（principals、CA、主机密钥）默认保留，重装可直接用。
# 状态目录下的 shell/（CA 私钥、审计）和 mesh.json 不动。
#
# 用法（root）：
#   sudo sh uninstall.sh [--platform linux|macos] [--purge]
#   sh uninstall.sh --prefix /tmp/mesh-sshd.dry   # 预演，只动 PREFIX 下的文件
#   sh uninstall.sh --dry-run                     # 只打印动作
#   --purge：一并删除 /etc/ssh/mesh-shell 与 /usr/local/bin/agent-mesh-gate
set -eu

PLATFORM=
PREFIX=
DRY_RUN=0
PURGE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --platform) PLATFORM=$2; shift 2 ;;
    --prefix) PREFIX=$2; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,10p' "$0" >&2; exit 64 ;;
    *) echo "unknown option: $1" >&2; sed -n '2,10p' "$0" >&2; exit 64 ;;
  esac
done

if [ -z "$PLATFORM" ]; then
  case "$(uname -s)" in
    Darwin) PLATFORM=macos ;;
    Linux) PLATFORM=linux ;;
    *) echo "cannot detect platform; pass --platform linux|macos" >&2; exit 64 ;;
  esac
fi
MESH_CONFIG="$PREFIX/etc/ssh/sshd_mesh_config"
MESH_DIR="$PREFIX/etc/ssh/mesh-shell"
GATE="$PREFIX/usr/local/bin/agent-mesh-gate"
UNIT="$PREFIX/etc/systemd/system/sshd-mesh.service"
PLIST="$PREFIX/Library/LaunchDaemons/ai.agent-mesh.sshd.plist"

emit() { printf '%s\n' "$*"; }

rm_file() {
  f=$1
  if [ ! -e "$f" ]; then emit "unchanged: $f absent"; return 0; fi
  emit "remove: $f"
  [ "$DRY_RUN" -eq 1 ] && return 0
  rm -f "$f"
}

if [ -z "$PREFIX" ] && [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "must run as root (or use --prefix/--dry-run)" >&2
  exit 77
fi
if [ "$DRY_RUN" -eq 1 ]; then
  emit "== dry-run: no changes will be made =="
fi

# 1. 停服务，删单元和配置。
if [ "$PLATFORM" = linux ]; then
  if [ -z "$PREFIX" ] && [ "$DRY_RUN" -eq 0 ]; then
    if systemctl is-active --quiet sshd-mesh 2>/dev/null || systemctl is-enabled --quiet sshd-mesh 2>/dev/null; then
      systemctl disable --now sshd-mesh
      emit "stopped+disabled: sshd-mesh.service (established sessions keep running)"
    else
      emit "unchanged: sshd-mesh.service not active/enabled"
    fi
  else
    emit "skip: systemctl disable --now sshd-mesh (prefix/dry-run)"
  fi
  rm_file "$UNIT"
  if [ -z "$PREFIX" ] && [ "$DRY_RUN" -eq 0 ]; then systemctl daemon-reload; fi
else
  if [ -z "$PREFIX" ] && [ "$DRY_RUN" -eq 0 ]; then
    if launchctl print "system/ai.agent-mesh.sshd" >/dev/null 2>&1; then
      launchctl bootout system/ai.agent-mesh.sshd
      emit "bootout: ai.agent-mesh.sshd (its sessions end with it)"
    else
      emit "unchanged: ai.agent-mesh.sshd not bootstrapped"
    fi
  else
    emit "skip: launchctl bootout (prefix/dry-run)"
  fi
  rm_file "$PLIST"
fi
rm_file "$MESH_CONFIG"

# 2. 授权资产只在 --purge 时删除。
if [ "$PURGE" -eq 1 ]; then
  rm_file "$GATE"
  if [ -d "$MESH_DIR" ]; then
    emit "remove: $MESH_DIR/ (host key, trusted_cas, principals)"
    if [ "$DRY_RUN" -eq 0 ]; then rm -rf "$MESH_DIR"; fi
  fi
else
  emit "keep: $GATE and $MESH_DIR/ (pass --purge to remove them too)"
fi

emit "== uninstall done =="
emit "next: set shell.enabled to false in mesh.json if this node should stop offering the shell channel."
