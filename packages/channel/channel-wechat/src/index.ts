import { definePlugin } from '@agent-mesh/host'
import { channelSection } from '@agent-mesh/infra/config/channel-fields'
import { wechatChannel } from './channel.ts'

export * from './api.ts'

/** 微信：助理的文字渠道。 */
export default definePlugin({ name: 'mesh-channel-wechat', config: [channelSection(wechatChannel)], extensions: { channel: wechatChannel } })
