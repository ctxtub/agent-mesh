// provenance: synthetic — 回环渠道声明，写法对齐 packages/channel/<渠道>/src/channel.ts。
import { channelFields } from '@agent-mesh/infra/config/channel-fields'
import { createLoopbackChannel } from './index.mjs'

export const loopbackChannel = (server) => ({
  id: 'loopback',
  name: '回环',
  secretField: 'key',
  fileTool: Object.freeze({ name: 'loopback_send_file', description: '把主节点上的文件发送给回环渠道的本人，使用绝对路径' }),
  parse(raw, enabled, label) {
    const field = channelFields(raw, enabled, label, ['owner', 'key'])
    return { enabled, owner: field('owner'), key: field('key', true) }
  },
  privateValues: (settings) => [String(settings.owner)],
  create: (config, deps) => createLoopbackChannel(config, deps, server),
})
