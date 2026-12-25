# @agent-mesh/tasks

本机接单与执行：任务状态机、审批、会话、过程转录、重启恢复和推送。

- 提供：`ctx.meshEngine`、`ctx.meshDrivers`、`ctx.meshPush`、`ctx.meshAgentApi`、`ctx.meshSessions`

## 扩展点

任务结束时发出 `mesh/task-finished` 事件。`$driverOverrides`、`$recoveryQueryMs`、`$transcriptCaps` 端口供测试替换宿主驱动、调短对账查询和转录上限。
