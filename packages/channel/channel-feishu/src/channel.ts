import type { AssistantChannelDeclaration } from '@agent-mesh/contracts/assistant-channel'
import { channelFields } from '@agent-mesh/infra/config/channel-fields'
import { MeshError } from '@agent-mesh/kernel/errors'
import { createFeishuChannel, type FeishuChannelConfig } from './inbound.ts'

export const feishuChannel: AssistantChannelDeclaration = {
  id: 'feishu',
  name: '飞书',
  secretField: 'appSecret',
  fileTool: Object.freeze({
    name: 'feishu_send_file',
    description: '把主节点上的文件或图片发到飞书，使用绝对路径，最大 30 MB；超过 10 MB 的图片按文件发送',
  }),
  ownerRef: (settings) => settings.ownerChatId as string | undefined,
  parse(raw, enabled, label) {
    const field = channelFields(raw, enabled, label, ['appId', 'appSecret', 'ownerOpenIds', 'ownerChatId'])
    const { ownerOpenIds = [], ownerChatId } = raw
    if (!Array.isArray(ownerOpenIds) || (enabled && !ownerOpenIds.length) || !ownerOpenIds.every((id) => typeof id === 'string' && /^\S+$/.test(id)))
      throw new MeshError(-32602, `Invalid ${label}.ownerOpenIds`)
    if (ownerChatId !== undefined && (typeof ownerChatId !== 'string' || !/^\S+$/.test(ownerChatId)))
      throw new MeshError(-32602, `Invalid ${label}.ownerChatId`)
    return {
      enabled,
      appId: field('appId'),
      appSecret: field('appSecret', true),
      ownerOpenIds: [...new Set<string>(ownerOpenIds)],
      ...(ownerChatId ? { ownerChatId } : {}),
    }
  },
  privateValues: (settings) => {
    const { appId, ownerOpenIds, ownerChatId } = settings as unknown as FeishuChannelConfig
    return [appId, ...ownerOpenIds, ...(ownerChatId ? [ownerChatId] : [])]
  },
  create: (config, deps) => createFeishuChannel(config as unknown as FeishuChannelConfig, deps),
}
