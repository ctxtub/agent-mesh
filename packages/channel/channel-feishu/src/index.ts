import { definePlugin } from '@agent-mesh/host'
import { channelSection } from '@agent-mesh/infra/config/channel-fields'
import { feishuChannel } from './channel.ts'
import { noticeChannel, noticeSection } from './notice.ts'

/** 飞书：助理的文字渠道，以及不经助理的通知直发。 */
export default definePlugin({
  name: 'mesh-channel-feishu',
  config: [channelSection(feishuChannel), noticeSection],
  extensions: { channel: feishuChannel, noticeChannel },
})
