#!/bin/sh
# install.sh —— 在目标机安装 Agent Mesh 专用 sshd 实例。
# 可重复执行，已就位的文件和服务会跳过；从不修改系统 sshd。
#
# 用法（目标机上以 root 运行）：
#   sudo sh install.sh --listen 100.x.y.z --port 36999 \
#        --state-dir /var/lib/agent-mesh/state --repo /path/to/agent-mesh \
#        [--platform linux|macos] [--node /abs/path/node] [--extra-ca FILE]
#        [--pam yes|no]
# 干跑/预演（不碰系统路径，所有内容写入 PREFIX 下）：
#   sh install.sh --prefix /tmp/mesh-sshd.dry --listen 127.0.0.1 --port 36998 ...
#   sh install.sh --dry-run ...        # 只打印动作，不写任何文件
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLATFORM=
LISTEN=
PORT=36999
STATE_DIR=
REPO=
NODE=
EXTRA_CA=
PAM=
PREFIX=
DRY_RUN=0
NO_START=0
NO_CHECK=0

usage() {
  sed -n '2,12p' "$0" >&2
  exit 64
}

while [ $# -gt 0 ]; do
  case "$1" in
    --platform) PLATFORM=$2; shift 2 ;;
    --listen) LISTEN=$2; shift 2 ;;
    --port) PORT=$2; shift 2 ;;
    --state-dir) STATE_DIR=$2; shift 2 ;;
    --repo) REPO=$2; shift 2 ;;
    --node) NODE=$2; shift 2 ;;
    --extra-ca) EXTRA_CA=$2; shift 2 ;;
    --pam) PAM=$2; shift 2 ;;
    --prefix) PREFIX=$2; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --no-check) NO_CHECK=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done

[ -n "$LISTEN" ] || { echo "--listen is required (tailnet IP of this node)" >&2; usage; }
[ -n "$STATE_DIR" ] || { echo "--state-dir is required (mesh CA lives at <state-dir>/shell/ca)" >&2; usage; }
[ -n "$REPO" ] || { echo "--repo is required (checkout containing bin/agent-mesh.mjs)" >&2; usage; }
case "$PORT" in ''|*[!0-9]*) echo "--port must be an integer" >&2; usage ;; esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || { echo "--port out of range" >&2; usage; }

if [ -z "$PLATFORM" ]; then
  case "$(uname -s)" in
    Darwin) PLATFORM=macos ;;
    Linux) PLATFORM=linux ;;
    *) echo "cannot detect platform; pass --platform linux|macos" >&2; usage ;;
  esac
fi
[ "$PLATFORM" = linux ] || [ "$PLATFORM" = macos ] || { echo "--platform must be linux|macos" >&2; usage; }

if [ -z "$NODE" ]; then
  NODE=$(command -v node || true)
  [ -n "$NODE" ] || { echo "node not found in PATH; pass --node /abs/path/node" >&2; usage; }
fi
[ -x "$NODE" ] || { echo "--node is not executable: $NODE" >&2; usage; }

CA_PUB="$STATE_DIR/shell/ca.pub"
[ -f "$CA_PUB" ] || {
  echo "mesh CA public key not found: $CA_PUB" >&2
  echo "start the daemon once (it auto-generates {stateDir}/shell/ca) or pre-generate" >&2
  echo "as the daemon user: ssh-keygen -q -t ed25519 -f \"$STATE_DIR/shell/ca\" -N '' -C agent-mesh-shell-ca" >&2
  exit 66
}

if [ -z "$PAM" ]; then
  if [ -n "$PREFIX" ]; then PAM=no; else PAM=yes; fi
fi
case "$PAM" in yes) USEPAM_LINE='UsePAM yes' ;; no) USEPAM_LINE='UsePAM no' ;; *) echo "--pam must be yes|no" >&2; usage ;; esac

# prefix 模式下一切目标路径都在 PREFIX 之下（含渲染进配置的绝对路径）。
P=$PREFIX
ETC="$P/etc"
MESH_DIR="$ETC/ssh/mesh-shell"
PRINCIPALS_DIR="$MESH_DIR/principals"
MESH_CONFIG="$ETC/ssh/sshd_mesh_config"
GATE="$P/usr/local/bin/agent-mesh-gate"
if [ "$PLATFORM" = linux ]; then
  PIDFILE="$P/run/sshd-mesh.pid"
  UNIT="$P/etc/systemd/system/sshd-mesh.service"
  PLIST=
else
  PIDFILE="$P/var/run/sshd-mesh.pid"
  UNIT=
  PLIST="$P/Library/LaunchDaemons/ai.agent-mesh.sshd.plist"
fi

emit() { printf '%s\n' "$*"; }

# install_file SRC DST MODE —— 内容相同即跳过（幂等核心）。
install_file() {
  src=$1 dst=$2 mode=$3
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    emit "unchanged: $dst"
    return 0
  fi
  emit "install: $dst (mode $mode)"
  [ "$DRY_RUN" -eq 1 ] && return 0
  mkdir -p "$(dirname "$dst")"
  cat "$src" > "$dst"
  chmod "$mode" "$dst"
}

ensure_dir() {
  dir=$1 mode=$2
  if [ -d "$dir" ]; then emit "unchanged: $dir/"; return 0; fi
  emit "mkdir: $dir (mode $mode)"
  [ "$DRY_RUN" -eq 1 ] && return 0
  mkdir -p "$dir"
  chmod "$mode" "$dir"
}

if [ -z "$PREFIX" ] && [ "$(id -u)" -ne 0 ]; then
  echo "must run as root (or use --prefix/--dry-run)" >&2
  exit 77
fi
if [ "$DRY_RUN" -eq 1 ]; then
  emit "== dry-run: no changes will be made (platform=$PLATFORM prefix='${PREFIX:-/}') =="
fi

# 1. mesh-shell 目录：CA 公钥、merged trusted_cas、独立 host key、principals/。
ensure_dir "$MESH_DIR" 755
ensure_dir "$PRINCIPALS_DIR" 755
install_file "$CA_PUB" "$MESH_DIR/ca.pub" 644

TCAS_TMP=$(mktemp)
CFG_TMP=
GATE_TMP=
trap 'rm -f "$TCAS_TMP" "$CFG_TMP" "$GATE_TMP"' 0
if [ -n "$EXTRA_CA" ]; then
  [ -f "$EXTRA_CA" ] || { echo "--extra-ca not found: $EXTRA_CA" >&2; exit 66; }
  cat "$EXTRA_CA" "$CA_PUB" | sort -u > "$TCAS_TMP"
else
  cat "$CA_PUB" > "$TCAS_TMP"
fi
install_file "$TCAS_TMP" "$MESH_DIR/trusted_cas" 600

HOST_KEY="$MESH_DIR/ssh_host_ed25519_key"
if [ -f "$HOST_KEY" ]; then
  emit "unchanged: $HOST_KEY (dedicated host key exists)"
elif [ "$DRY_RUN" -eq 1 ]; then
  emit "keygen: $HOST_KEY (ed25519)"
else
  ssh-keygen -q -t ed25519 -f "$HOST_KEY" -N '' -C "agent-mesh-sshd-host"
  chmod 600 "$HOST_KEY"; chmod 644 "$HOST_KEY.pub"
  emit "keygen: $HOST_KEY"
fi

# 2. 渲染专用 sshd 配置并语法自检。
CFG_TMP=$(mktemp)
sed -e "s|@PORT@|$PORT|g" \
    -e "s|@LISTEN_ADDR@|$LISTEN|g" \
    -e "s|@PIDFILE@|$PIDFILE|g" \
    -e "s|@GATE@|$GATE|g" \
    -e "s|@USEPAM@|$USEPAM_LINE|g" \
    -e "s|@MESH_DIR@|$MESH_DIR|g" \
    "$SCRIPT_DIR/sshd_mesh_config" > "$CFG_TMP"
install_file "$CFG_TMP" "$MESH_CONFIG" 600

# 3. gate 包装器（ForceCommand 入口）。
GATE_TMP=$(mktemp)
{
  printf '#!/bin/sh\n'
  printf 'exec %s %s/bin/agent-mesh.mjs shell-gate --state-dir %s "$@"\n' "$NODE" "$REPO" "$STATE_DIR"
} > "$GATE_TMP"
install_file "$GATE_TMP" "$GATE" 755
rm -f "$GATE_TMP"

SSHD_BIN=$(command -v sshd || true)
[ -n "$SSHD_BIN" ] || SSHD_BIN=/usr/sbin/sshd
if [ "$DRY_RUN" -eq 0 ] && [ "$NO_CHECK" -eq 0 ]; then
  if [ -x "$SSHD_BIN" ]; then
    if "$SSHD_BIN" -t -f "$MESH_CONFIG" 2>&1; then
      emit "check: sshd -t -f $MESH_CONFIG ok"
    else
      emit "FATAL: sshd config test failed: $MESH_CONFIG" >&2
      exit 65
    fi
  else
    emit "warn: sshd binary not found; skipped config self-test" >&2
  fi
fi

# 4. 服务单元并启用实例（prefix/--no-start 模式跳过系统动作）。
if [ "$PLATFORM" = linux ]; then
  install_file "$SCRIPT_DIR/sshd-mesh.service" "$UNIT" 644
  if [ -z "$PREFIX" ] && [ "$DRY_RUN" -eq 0 ] && [ "$NO_START" -eq 0 ]; then
    systemctl daemon-reload
    if systemctl is-enabled --quiet sshd-mesh 2>/dev/null; then
      emit "unchanged: sshd-mesh.service already enabled"
    else
      systemctl enable sshd-mesh
      emit "enabled: sshd-mesh.service"
    fi
    if systemctl is-active --quiet sshd-mesh 2>/dev/null; then
      emit "unchanged: sshd-mesh.service already active"
    else
      systemctl start sshd-mesh
      emit "started: sshd-mesh.service"
    fi
  else
    emit "skip: systemctl enable/start (prefix/dry-run/no-start)"
  fi
else
  install_file "$SCRIPT_DIR/ai.agent-mesh.sshd.plist" "$PLIST" 644
  if [ -z "$PREFIX" ] && [ "$DRY_RUN" -eq 0 ] && [ "$NO_START" -eq 0 ]; then
    if launchctl print "system/ai.agent-mesh.sshd" >/dev/null 2>&1; then
      emit "unchanged: ai.agent-mesh.sshd already bootstrapped"
    else
      launchctl bootstrap system "$PLIST"
      emit "bootstrapped: ai.agent-mesh.sshd"
    fi
  else
    emit "skip: launchctl bootstrap (prefix/dry-run/no-start)"
  fi
fi

emit "== install done =="
emit "next: point mesh.json shell.sshd.port to $PORT and hostKeyFile to $MESH_DIR/ssh_host_ed25519_key.pub,"
emit "then verify with: agent-mesh shell exec NODE -- id"
