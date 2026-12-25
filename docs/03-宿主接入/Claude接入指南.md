# Claude Code 接入指南

Claude Code 有两种接法：

- **接任务也派任务**：`plugin` 写 `t3`，由本机 T3 里的 Claude 实例执行。
- **只派任务**：`plugin` 写 `caller`，不需要 T3。

两种接法都会装好内置的 `agent_mesh`、共享 MCP、全局设定和技能。授权、额度、提问和验证等共同部分见 [T3 接单指南](T3接单指南.md)，本文只写 Claude 的不同。

---

## 1. 配置

接任务：

```json
{
  "agents": {
    "claude": {
      "plugin": "t3",
      "host": "claude-code",
      "connector": "claude-native",
      "t3InstanceId": "claudeAgent",
      "t3ProjectId": "T3_PROJECT_ID",
      "runtimeMode": "approval-required",
      "mcpCommand": "/ABS/BIN/claude"
    }
  },
  "skills": { "targets": { "claude": "/ABS/HOME/.claude/skills" } },
  "mcp": { "targets": ["claude"] },
  "settings": { "targets": ["claude"] }
}
```

只派任务：

```json
{
  "agents": {
    "claude": { "plugin": "caller", "host": "claude-code", "connector": "claude-native" }
  }
}
```

`caller` 不执行任务，写了 `command`、`prefixArgs`、`cwd`、`hostFile` 或 `env` 会被拒绝。

先以运行守护的用户登录好 Claude Code。

---

## 2. 装到哪里

| 内容 | 位置 |
| --- | --- |
| MCP | 通过 `claude mcp add-json -s user` 写进 `~/.claude.json` |
| 全局设定 | `~/.claude/CLAUDE.md` 末尾的标记段 |
| 技能 | `skills.targets.claude` 指定的目录 |
| 身份文件 | 配置目录下的 `claude-host.json` |

守护设置了 `CLAUDE_CONFIG_DIR` 时，前两项写到那个目录，`skills.targets` 也要指过去。

改动在新会话里生效。

---

## 3. 权限

接任务时按 `runtimeMode` 开线程，审批在 T3 里处理。自己打开的 Claude Code 会话用它自己的权限设置，Mesh 不干预。

---

## 4. 模型与验证

- 推理档位的字段是 `effort`。同一个会话续接时沿用线程的设置，要换模型或档位就用新会话。
- 额度是 5 小时和周两个窗口。
- 新开一个 Claude 会话，调用 `agent_mesh_agents_list`，确认 `self.ref` 是这个 Agent。接任务的再从别的 Agent 派一条“只回复 OK”，用同一个会话再派一次，确认在原线程里继续。
