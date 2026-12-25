import type { AssistantChannelDeclaration } from '@agent-mesh/contracts/assistant-channel'
import { channelFields } from '@agent-mesh/infra/config/channel-fields'
import { ensure, url } from '@agent-mesh/kernel/errors'
import { createWechatChannel } from './client.ts'
import type { WechatConfig } from './link.ts'

export const wechatChannel: AssistantChannelDeclaration = {
  id: 'wechat',
  name: '微信',
  secretField: 'token',
  fileTool: Object.freeze({ name: 'wechat_send_file', description: '把主节点上的文件或图片发送给微信用户，使用绝对路径，最大 30 MB' }),
  ownerRef: (settings) => settings.ownerUserId as string | undefined,
  parse(raw, enabled, label) {
    const field = channelFields(raw, enabled, label, ['baseUrl', 'accountId', 'ownerUserId', 'token'])
    const baseUrl = field('baseUrl')
    if (baseUrl) ensure(url(baseUrl).protocol === 'https:', `Invalid ${label}.baseUrl`)
    return { enabled, baseUrl, accountId: field('accountId'), ownerUserId: field('ownerUserId'), token: field('token', true) }
  },
  privateValues: (settings) => [String(settings.accountId), String(settings.ownerUserId)],
  create: (config, deps) => createWechatChannel(config as unknown as WechatConfig, deps),
}
