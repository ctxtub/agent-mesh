/** 通知直发：用应用凭据把通知发到群或用户本人的私聊，不经助理。凭据只接受引用。 */
import type { Extensions, Loose, NoticeSend } from '@agent-mesh/host'
import { type ConfigSection, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { type Env, isSecretRef } from '@agent-mesh/infra/secrets'
import { ensure } from '@agent-mesh/kernel/errors'
import { FeishuClient } from './client.ts'

declare module '@agent-mesh/infra/config' {
  interface AutomationConfig {
    feishu?: { appId?: string; appSecret?: string; chatId?: string }
  }
}

export const noticeSection: ConfigSection = {
  key: 'automation.feishu',
  parse(input, { label }) {
    const { appId, appSecret, chatId, ...rest } = objectSection(input, label)
    onlyKeys(rest, new Set(), label)
    if (appSecret !== undefined) ensure(isSecretRef(appSecret), `${label}.appSecret must be "env:NAME" or "envfile:/absolute/path#NAME"`)
    const present = [appId, appSecret, chatId].filter((value) => value !== undefined).length
    ensure(present === 0 || present === 3, `${label}.appId, appSecret and chatId must be configured together`)
    if (!present) return {}
    ensure(typeof appId === 'string' && appId.trim().length > 0, `Invalid ${label}.appId`)
    ensure(typeof chatId === 'string' && chatId.trim().length > 0, `Invalid ${label}.chatId`)
    return { appId, appSecret, chatId }
  },
  secrets: ({ appSecret }) => [{ field: 'appSecret', value: appSecret }],
}

/** 用户与机器人私聊的会话。会话属于哪个应用，就只能用哪个应用发，所以凭据取自同一个渠道配置。 */
function directChat({ automation }: Loose) {
  const { appId, appSecret, ownerChatId } = (automation?.assistant?.channels?.feishu ?? {}) as Partial<Record<string, string>>
  if (!appId || !appSecret || !ownerChatId) return
  ensure(ownerChatId !== automation?.feishu?.chatId, 'automation.assistant.channels.feishu.ownerChatId must be the private chat, not automation.feishu.chatId')
  return { appId, appSecret, chatId: ownerChatId }
}

/** 失败原因会存进通知记录，不带会话编号。 */
function sender({ appId, appSecret, chatId }: { appId: string; appSecret: string; chatId: string }, env: Env): NoticeSend {
  const client = new FeishuClient({ appId, appSecret }, { env })
  return async (message) => {
    const result = await client.send({ chatId, ...message })
    return result.status === 'sent' ? result : { ...result, error: result.error.replaceAll(chatId, '[会话]') }
  }
}

export const noticeChannel: Extensions['noticeChannel'] = {
  id: 'feishu',
  open({ automation }, env) {
    const { appId, appSecret, chatId } = automation?.feishu ?? {}
    return appId && appSecret && chatId ? sender({ appId, appSecret, chatId }, env) : undefined
  },
  openDirect(config, env) {
    const chat = directChat(config)
    return chat && sender(chat, env)
  },
  chats: (config) => ({ group: config.automation?.feishu?.chatId, direct: directChat(config)?.chatId }),
}
