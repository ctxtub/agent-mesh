# @agent-mesh/shell

跨节点执行命令、开终端和传文件，走 Mesh 专用的 sshd，会话与执行都写审计。

- 提供：`ctx.meshShell`
- 配置：`shell`

## 其他入口

`./gate` 是 sshd 调用的门禁进程，以独立进程运行。
