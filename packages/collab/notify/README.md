# @agent-mesh/notify

用户通知：通知收件箱、发群、急事提级和兜底，以及磁盘余量提醒。其他模块要告诉用户任何事都经过这里。

- 提供：`ctx.meshNotify`
- 配置：`automation.notices`、`automation.notify`
- 去向、提级、兜底和样子见[发到哪里](../../../docs/02-核心设计/定时任务与通知收件箱设计.md#发到哪里)。
- 个人对话的发送函数不对外给，只有 `speak`（助理的话）和 `escalation.ts`（兜底）用。
- 助理用 `ctx.meshNotify.escalations.attend` 登记自己，有急事时被叫醒；没有登记的节点直接兜底。
- `ctx.meshNotify.watch` 告知每次往聊天会话里发通知的开始和结束，助理据此判断有没有插话。

## 扩展点

渠道包在 `extensions.noticeChannel` 登记外投渠道，凭据也由它自己声明；能发本人私聊的再给 `openDirect` 和 `chats`。这里只按标识投递，不点名具体渠道，由架构测试检查。
