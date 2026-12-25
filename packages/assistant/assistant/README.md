# @agent-mesh/assistant

常驻助理：对话、任务台账、决策卡、待办与备忘、长期记忆、巡查和通话。

- 提供：`ctx.meshAssistant`
- 依赖：`ctx.meshAutomation`、`ctx.meshBrain`、`ctx.meshDelegations`、`ctx.meshDirectory`、`ctx.meshEngine`、`ctx.meshInbox`、`ctx.meshMcps`、`ctx.meshNotify`
- 配置：`automation.assistant`、`automation.assistant.channels`

## 扩展点

文字渠道来自 `extensions.channel`，语音来自 `extensions.voice`。助理只按声明的能力工作，不点名具体渠道，由架构测试检查。
