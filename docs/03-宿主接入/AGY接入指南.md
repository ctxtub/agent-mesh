# Antigravity 接入指南

Antigravity（AGY）由 T3 Code 托管，登录和会话都在 T3 里。它有两种接法：

- **接任务也派任务**：`plugin` 写 `t3`。
- **只派任务**：`plugin` 写 `caller`。

授权、额度、提问和验证等共同部分见 [T3 接单指南](T3接单指南.md)，本文只写 Antigravity 的不同。

---

## 1. 找到实例目录

T3 给每个 Antigravity 实例一个独立目录，MCP、技能和全局设定都装在里面：

```text
~/.t3/userdata/providers/antigravity/<实例键的 SHA-256>/
├── AGENTS.md                # 全局设定
└── config/
    ├── mcp_config.json      # MCP
    └── skills/              # 技能
```

守护按 `t3InstanceId` 自己算出这个目录。技能目录要手工写进配置，用下面的命令算出来，把末尾的 `antigravity` 换成 T3 里的实例键：

```sh
node -p 'require("node:path").join(require("node:os").homedir(), ".t3/userdata/providers/antigravity", require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex"), "config/skills")' antigravity
```

---

## 2. 配置

```json
{
  "agents": {
    "antigravity": {
      "plugin": "t3",
      "host": "antigravity",
      "connector": "antigravity-native",
      "t3InstanceId": "antigravity",
      "t3ProjectId": "T3_PROJECT_ID",
      "runtimeMode": "approval-required"
    }
  },
  "skills": { "targets": { "antigravity": "/ABS/T3/INSTANCE/config/skills" } },
  "mcp": { "targets": ["antigravity"] },
  "settings": { "targets": ["antigravity"] }
}
```

- 只派任务时写 `"plugin": "caller"`，不写 `t3ProjectId` 和 `runtimeMode`。`t3InstanceId` 可以省略，省略时 T3 里必须正好有一个启用的 Antigravity 实例。
- T3 的数据目录不在默认位置时，用 `t3UserdataDir`、`t3CachesDir` 写绝对路径，或直接用 `profile` 写实例目录。
- 不能写 `mcpCommand`，守护直接改实例目录里的文件。

### 使用代理时

实例在 T3 里配置了 `HTTP_PROXY` 或 `HTTPS_PROXY` 时，`NO_PROXY` 和 `no_proxy` 都要包含内网 MCP 的地址，例如 Tailscale 的 `100.64.0.0/10`。否则内网 MCP 的请求也会走代理，工具一直连不上，日志里反复出现 `MCP: 1 server(s) still connecting`。改完后新开的会话生效。

---

## 3. 权限

按 `runtimeMode` 开线程，工具审批在 T3 里处理。

---

## 4. 模型与额度

- 推理档位的字段是 `thought_level`。
- 额度分两类，各有 5 小时和周窗口：`gemini-*` 模型用 Gemini 一类，`claude-*` 和 `gpt-*` 模型用 Claude·GPT 一类。一类用完只影响这一类的模型。

---

## 5. 验证

1. 看实例目录的 `config/mcp_config.json`，应该有 `agent_mesh` 和共享的 MCP。`antigravity mcp list` 看的是个人默认目录，不能用来核对。
2. 在 T3 里用这个实例新开会话，调用 `agent_mesh_agents_list`，确认 `self.ref` 是这个 Agent，并确认会话读到了全局设定里的内容。
3. 从别的 Agent 派一条“只回复 OK”，用同一个会话再派一次。

实例装了 MCP 之后，T3 不再用它生成标题之类的后台文字，需要的话在 T3 里另选一个模型。对话和工具不受影响。
