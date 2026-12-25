# @agent-mesh/transport-mcp

MCP 服务端，两个入口共用一份工具处理：

- `serveMcp`：给本机宿主用，走标准输入输出，由 `agent-mesh mcp` 启动。
- `servePublicMcp`：给云端客户端用，走 HTTP，由 `agent-mesh mcp-public` 启动，见[公网入口](../../../docs/02-核心设计/共享知识库设计.md#36-公网入口)。

工具清单和使用说明由守护给出，这里只校验参数，再把调用转成控制 socket 上的命令。
