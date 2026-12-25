const SEEN_MESSAGE_LIMIT = 500

export interface WechatState {
  getUpdatesBuf: string
  contextToken: string
  seenMessageIds: string[]
  lastInboundAt: number | null
}

/** 只留收消息所需的四项，类型不对的字段按缺省值处理。 */
export function wechatState(json: unknown): WechatState {
  const source = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {}
  const seen = Array.isArray(source.seenMessageIds) ? source.seenMessageIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
  const at = source.lastInboundAt
  return {
    getUpdatesBuf: typeof source.getUpdatesBuf === 'string' ? source.getUpdatesBuf : '',
    contextToken: typeof source.contextToken === 'string' ? source.contextToken : '',
    seenMessageIds: seen.slice(-SEEN_MESSAGE_LIMIT),
    lastInboundAt: typeof at === 'number' && Number.isFinite(at) && at >= 0 ? at : null,
  }
}
