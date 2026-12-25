# DSH 接入指南

DeepSeek Harness（DSH）作为 T3 Code 的 ACP 实例接任务，自己的会话里也能用 `agent_mesh` 派任务。

授权、提问和验证等共同部分见 [T3 接单指南](T3接单指南.md)，本文只写 DSH 的不同。

---

## 1. 在 T3 里登记

先以运行 T3 的用户确认 `dsh --profile acp` 能启动，再在 T3 的 `providerInstances` 里加一个本地命令实例，路径都用绝对路径：

```json
{
  "acpLocal_dsh": {
    "driver": "acpRegistry",
    "displayName": "DSH",
    "enabled": true,
    "config": {
      "source": "local",
      "commandPath": "/ABS/NODE/bin/node",
      "commandArgs": ["/ABS/DSH/bin/dsh", "--profile", "acp"]
    }
  }
}
```

T3 刷新后，`~/.t3/caches/acpLocal_dsh.json` 的状态应该是 `ready`。`auth.status` 是 `unknown` 属于正常情况。DSH 由 T3 按需启动，空闲约 2 分钟后退出。

---

## 2. 权限

沙箱和审批由 DSH 自己的 profile 决定，默认的设置就能用。

只有在容器或专用设备上、能接受任务不经确认执行任何命令时，才考虑关掉它们：在 `acp` profile 的 `cordis.patch.yml` 里写：

```yaml
- id: sandbox-policy
  config:
    mode: danger-full-access
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: never
```

---

## 3. 登记到 Mesh

```json
{
  "agents": {
    "dsh": {
      "plugin": "t3",
      "host": "dsh",
      "connector": "dsh-acp",
      "t3InstanceId": "acpLocal_dsh",
      "t3ProjectId": "T3_PROJECT_ID",
      "runtimeMode": "approval-required"
    }
  },
  "skills": { "targets": { "dsh": "/ABS/DSH/skills" } },
  "mcp": { "targets": ["dsh"] },
  "settings": { "targets": ["dsh"] }
}
```

- `skills.targets.dsh` 写 DSH 实际加载的技能目录。
- 全局设定写进 `$DSH_HOME/AGENTS.md`，默认 `~/.dsh`。守护和 DSH 要用同一个 `DSH_HOME`，profile 要保留加载说明文件的 `agent-instructions`。
- 不能写 `mcpCommand`。

---

## 4. 让 DSH 加载 MCP

守护为每个实例生成一个 bundle 目录 `~/.local/share/agent-mesh/dsh-acp/<实例键>`，里面有内置的 `agent_mesh` 和共享 MCP。第一次生成后，在 DSH 的 `acp` profile 目录里引用它：

```sh
pnpm add link:$HOME/.local/share/agent-mesh/dsh-acp/acpLocal_dsh
```

再把包名加进 profile 的 `package.json`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "dsh-acp-mcp-acplocal-dsh"]
    }
  }
}
```

包名是 `dsh-acp-mcp-` 加上小写的实例键，字母、数字和连字符以外的字符换成连字符。之后 MCP 有更新，DSH 下次启动时自动读到。不要手工改 bundle 里的文件，改过会被当成本地改动，不再更新。

---

## 5. 模型与额度

模型 ID 形如 `["gateway","deepseek-v4.1-flash"]`，是提供方和模型的组合，指定模型时原样写。控制台和调度理由只显示模型名。推理档位的字段是 `reasoning_effort`。额度属于背后的模型网关，控制台显示“不支持”。

---

## 6. 验证与排障

```sh
agent-mesh agents list
agent-mesh models list --to mac/dsh
agent-mesh task send --to mac/dsh --text "只回复 OK" --wait 30s
```

| 现象 | 看哪里 |
| --- | --- |
| 实例没有就绪 | T3 实例键、启动命令和 profile 的路径，DSH 的登录态，T3 是不是用正确的用户在跑 |
| 会话里没有 Mesh 工具 | `mcp.targets`、profile 里的 `link:` 和 `bundles` |
| Agent 改名后身份不对 | 运行 `agent-mesh mcp-lib sync`，再对有本地改动的条目运行 `agent-mesh mcp-lib reinstall --name agent_mesh --target <节点>/<新名>` |
