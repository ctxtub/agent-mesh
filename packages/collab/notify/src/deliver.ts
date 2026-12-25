/** 发群一次，不重试。收件箱渠道就是已写入的那条通知，其余渠道的发送函数由渠道包登记。 */
import type { NoticeChannels } from '@agent-mesh/contracts/commands'
import type { NoticeMessage, NoticeResult, NoticeSend } from '@agent-mesh/host'
import { reasonOf } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'

export const INBOX = 'inbox'
/** 用户本人的私聊在回执里的键。只有助理说的话和兜底会记。 */
export const DIRECT = 'direct'
/** 本节点配置好的群；键是渠道标识，不含个人对话。 */
export type Senders = ReadonlyMap<string, NoticeSend>

export interface DeliverOutcome {
  complete: boolean
  channels: NoticeChannels
  /** 没有送达时的原因，已脱敏并截断。 */
  error?: string
}

const ERROR_CHARS = 1000
export const PUSH_ERROR_MAX = 200
export const clipError = (value: unknown, max = ERROR_CHARS): string => [...sanitize(value)].slice(0, max).join('')

export async function deliver(senders: Senders, channels: readonly string[], message: NoticeMessage): Promise<DeliverOutcome> {
  const outward = channels.filter((id) => id !== INBOX)
  const results = await Promise.all(outward.map((id) => sendOnce(senders.get(id), message, id)))
  const errors = results.flatMap((result) => (result.status === 'sent' ? [] : [result.error]))
  return {
    complete: errors.length === 0,
    channels: {
      ...Object.fromEntries(outward.map((id, i) => [id, results[i].status])),
      ...(channels.includes(INBOX) ? { [INBOX]: 'delivered' } : {}),
    },
    ...(errors.length ? { error: clipError(errors.join('；')) } : {}),
  }
}

/** 抛错时不知道对方是否收到，记 unknown，不补发。 */
export async function sendOnce(sender: NoticeSend | undefined, message: NoticeMessage, id: string): Promise<NoticeResult> {
  if (!sender) return { status: 'failed', error: `本节点没有配置通知渠道 ${id}` }
  try {
    return await sender(message)
  } catch (error) {
    return { status: 'unknown', error: reasonOf(error) }
  }
}
