type DeskConfig = { ownerOpenIds: string[] }

export interface InboundEvent {
  openId?: string
  chatId?: string
  chatType: string
  mentioned?: boolean
  [key: string]: unknown
}

export type InboundRejectionReason = 'unsupported-chat' | 'not-owner' | 'not-mentioned'

export type InboundFilterResult =
  | { accept: true }
  | {
      accept: false
      reason: InboundRejectionReason
      audit: {
        kind: 'feishu.inbound.ignored'
        at: string
        chatType: string
        chatId?: string
        senderTail: string
        mentioned: boolean
        reason: InboundRejectionReason
      }
    }

/** 只接收事件元数据，不解析消息中的自称、引用或 @ 文本。 */
function acceptInbound(config: DeskConfig, event: { openId?: string; chatType: string; mentioned?: boolean }): boolean {
  return (
    typeof event.openId === 'string' &&
    config.ownerOpenIds.includes(event.openId) &&
    (event.chatType === 'p2p' || (event.chatType === 'group' && event.mentioned === true))
  )
}

/** 入站过滤：命中返回 {accept:true}；拒绝时产出脱敏元数据，不含正文或完整 openId。 */
export function filterInbound(config: DeskConfig, event: InboundEvent, now: () => number = Date.now): InboundFilterResult {
  if (acceptInbound(config, event)) return { accept: true }
  const reason: InboundRejectionReason =
    event.chatType !== 'p2p' && event.chatType !== 'group'
      ? 'unsupported-chat'
      : typeof event.openId !== 'string' || !config.ownerOpenIds.includes(event.openId)
        ? 'not-owner'
        : 'not-mentioned'
  return {
    accept: false,
    reason,
    audit: {
      kind: 'feishu.inbound.ignored',
      at: new Date(now()).toISOString(),
      chatType: String(event.chatType ?? ''),
      ...(typeof event.chatId === 'string' && event.chatId ? { chatId: event.chatId } : {}),
      senderTail: typeof event.openId === 'string' ? event.openId.slice(-4) : '',
      mentioned: event.mentioned === true,
      reason,
    },
  }
}
