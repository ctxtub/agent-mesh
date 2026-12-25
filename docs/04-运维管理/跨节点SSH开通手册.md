# 跨节点 SSH 开通手册

让一台设备能被其他节点远程执行命令、开终端和传文件。通道的原理和授权规则见[跨节点 SSH 通道设计](../02-核心设计/跨节点SSH通道设计.md)。

只想让 Agent 在本机执行命令时，看[只在本机执行](#只在本机执行)一节就够。下面都在**目标设备**上操作。需要先具备：系统自带 `sshd`、`ssh`、`ssh-keygen`，设备已加入 Tailscale，守护已经跑起来，并且和发起方互相配好了 `peers`。

## 1. 准备 CA

守护第一次签发证书时会自动生成 `<状态目录>/shell/ca`。安装脚本要用到它的公钥，还没有时手工生成：

```sh
STATE=/path/to/state          # 换成实际的状态目录
ssh-keygen -q -t ed25519 -f "$STATE/shell/ca" -N '' -C agent-mesh-shell-ca
```

要用运行守护的那个账号执行。用 `sudo` 生成后必须改回属主，否则签发会报 `Shell certificate signing failed`。

## 2. 安装专用 sshd

```sh
sudo sh examples/sshd-mesh/install.sh \
  --listen 100.x.y.z \
  --port 36999 \
  --state-dir "$STATE" \
  --repo /path/to/agent-mesh \
  --node /opt/homebrew/bin/node
```

`--listen` 写本机的 Tailscale 地址；`--node` 可以省略，默认取当前的 `node`。

脚本可以重复执行，不会改系统 sshd。它安装：

| 位置 | 内容 |
| --- | --- |
| `/etc/ssh/sshd_mesh_config` | 专用实例的配置，写好后先用 `sshd -t` 检查 |
| `/etc/ssh/mesh-shell/` | 信任的 CA 公钥、独立的主机密钥、`principals/` |
| `/usr/local/bin/agent-mesh-gate` | 登录入口，指向仓库和状态目录 |
| systemd 单元或 LaunchDaemon | Linux 是 `sshd-mesh`，macOS 是 `ai.agent-mesh.sshd` |

想先看它会做什么，加 `--dry-run`；想在别处试装，加 `--prefix <目录>`。

## 3. 授权

两处必须成对，缺一处都会被拒绝。

`mesh.json`：

```json
"shell": {
  "enabled": true,
  "sshd": { "host": "100.x.y.z", "port": 36999, "hostKeyFile": "/etc/ssh/mesh-shell/ssh_host_ed25519_key.pub" },
  "grants": [
    { "from": "mac-primary/*", "unixUser": "root", "modes": ["exec"], "maxSessions": 2 },
    { "from": "mac-primary/@operator", "unixUser": "root", "modes": ["pty", "exec"], "maxSessions": 2 }
  ]
}
```

`/etc/ssh/mesh-shell/principals/<系统账号>`，每个来源一行：

```sh
sudo tee /etc/ssh/mesh-shell/principals/root >/dev/null <<'EOT'
mesh:mac-primary
mesh:mac-primary/@operator
EOT
sudo chmod 644 /etc/ssh/mesh-shell/principals/root
```

- `mac-primary/*` 对应 `mesh:mac-primary`，因为 sshd 不支持通配符。
- 文件权限必须是 `644`。sshd 用登录账号的身份读它，设成 `600` 会报 `Permission denied`，然后拒绝登录。
- `shell` 段改完自动生效。同时改了 `peers` 时要重启守护。

要让某个 Agent 用上这两个 MCP 工具，在**发起方**的 `mesh.json` 里给它加 `agents.<Agent>.shellExec: true`。

### 只在本机执行

本机的命令由守护直接执行，不需要 CA、专用 sshd 和 `principals`，只写授权。`unixUser` 必须是运行守护的账号：

```json
"shell": {
  "enabled": true,
  "grants": [{ "from": "cloud-primary/*", "unixUser": "root", "modes": ["exec"] }]
}
```

## 4. 验证

管理员命令都要带上 `--admin-file <状态目录>/operator.json`，下面省略。

在目标设备上：

```sh
agent-mesh doctor
```

`shell.principals` 和 `shell.sshd` 都应为 `ok`。前者不对时会给出修复命令。

在发起方：

```sh
agent-mesh shell exec NODE -- id
agent-mesh shell exec NODE --timings -- uptime      # 第二次起 reused 为 true，不到 1 秒
agent-mesh shell push /tmp/sample.txt NODE:/tmp/sample.txt
agent-mesh shell NODE                               # 交互终端，只有管理员能用
```

再确认自己原来登录这台设备的方式没有受影响。

## 5. 排查

| 现象 | 处理 |
| --- | --- |
| `Shell access is not granted` | 看目标设备 `<状态目录>/shell/audit/` 里的 `deny`，`from` 是对方的真实身份，按它补授权 |
| 授权有了，sshd 仍拒绝 | 核对 `principals` 是否缺行、权限是否为 `644` |
| `not-listening` | 专用 sshd 没起来。Linux 看 `journalctl -u sshd-mesh`，macOS 看 `/var/log/agent-mesh-sshd.log` |
| `hostkey-mismatch` | `hostKeyFile` 没有指向专用实例的主机公钥，或者端口被系统 sshd 占用 |
| 启动时报 `Duplicate inbound credential` | 两个节点用了同一个入站凭据，每个节点要各用一个 |
| `SSH_LOGIN_FAILED` | 证书签了但登录不上。先看专用 sshd 有没有起来，再看上面两份日志 |
| `SHELL_REFUSED` | 目标设备两次都不认这条连接，命令没有执行。原因看它审计里的 `deny` |
| `the grant is for ...` | 本机执行的授权写了别的系统账号，改成运行守护的账号 |

给设备的 `~/.ssh/config` 追加内容前，先确认文件以换行结尾。否则 `Host` 会粘在上一行末尾，后面的设置变成对所有连接生效。

清理调试进程时按进程号停，不要用 `pkill -f agent-mesh`，那会连守护和控制台一起停掉。

## 6. 停用和卸载

临时停用：把 `shell.enabled` 设为 `false`，现有的连接和正在跑的命令几秒内终止。

卸载专用 sshd：

```sh
sudo sh examples/sshd-mesh/uninstall.sh             # 停服务，删配置
sudo sh examples/sshd-mesh/uninstall.sh --purge     # 再删主机密钥、principals 和登录入口
```

CA 和审计留在状态目录里，重装时可以直接用。怀疑 CA 泄露时，删掉 `<状态目录>/shell/ca` 和 `ca.pub`，重新生成后再跑一次安装脚本。
