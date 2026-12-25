/** 飞书渠道插件换上假的通知直发：sent 收集发出的消息，reply 决定每次的结果，opened 是建立直发时看到的配置和环境。 */
import feishu from '@agent-mesh/channel-feishu'
import { withExtensions } from './assistant-host.mjs'

export const FEISHU_DIRECT = { appId: 'cli_fixture', appSecret: 'env:TEST_TOKEN', chatId: 'oc_fixture' }

export function feishuSender(reply = async () => ({ status: 'sent' })) {
  const sent = []
  const opened = []
  const noticeChannel = {
    id: 'feishu',
    open(config, env) {
      if (!feishu.extensions.noticeChannel.open(config, env)) return
      opened.push({ config: config.automation.feishu, env })
      return async (message) => {
        sent.push(message)
        return reply(message, sent.length)
      }
    },
  }
  return { sent, opened, extra: [withExtensions(feishu, { noticeChannel })] }
}
