# @agent-mesh/brain

助理的大脑。内部挂载 DSH 的会话、工具、压缩、重试和图片附件组件，对外只有一轮对话的接口。组件版本锁定，升级见运维文档。

- 提供：`ctx.meshBrain`
- 配置：`automation.assistant.brain`

## 行为

主会话保存在 `stateDir/assistant/brain/sessions/`，重启后接着用；后台轮次用临时会话。用户发来的图片存在同级的 `images/`，会话不再用到就删。密钥每次请求时现取，输出一律脱敏。只在助理启用时加载 DSH 组件。

## 扩展点

`$assistantBrain` 端口可换掉整个大脑，测试用。
