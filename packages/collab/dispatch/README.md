# @agent-mesh/dispatch

智能调度：给没有指定对象的任务选设备、Agent 和模型，判断任务失败的原因并据此冷却，维护主节点的公共调度策略。

- 提供：`ctx.meshDispatch`
- 依赖：`ctx.meshDelegations`、`ctx.meshDirectory`、`ctx.meshEngine`、`ctx.meshModels`
- 配置：`scheduler`
