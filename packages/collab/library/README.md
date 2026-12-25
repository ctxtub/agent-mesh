# @agent-mesh/library

共享技能、MCP 库和全局设定：保存版本、同步到各节点、装进各宿主，并记录安装审计。

- 提供：`ctx.meshSkills`、`ctx.meshMcps`、`ctx.meshSettings`
- 依赖：`ctx.meshDirectory`、`ctx.meshNotify`
- 配置：`mcp`、`settings`、`skills`

## 其他入口

`./runner` 是由库启动的 MCP 子进程入口，以独立进程运行。

## 扩展点

宿主适配包声明技能目录、MCP 配置文件和说明文件的位置，分发按声明执行。
