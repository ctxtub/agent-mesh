# @agent-mesh/channel-feishu

飞书机器人：助理的文字渠道（收文字、图文、图片、文件和语音，发文字和文件，处理中在消息上加表情），以及往群和个人对话发送的函数。什么消息发到哪里由通知包决定。

- 配置：助理渠道 `automation.assistant.channels.feishu`，发群 `automation.feishu`；个人对话是助理渠道里的 `ownerChatId`

## 扩展点

声明 `extensions.channel` 和 `extensions.noticeChannel`，由助理和通知取用。
