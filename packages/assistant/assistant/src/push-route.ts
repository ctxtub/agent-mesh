/** 助理主动说的话先推哪里，由配置 automation.assistant.push 决定。 */
import type { AssistantChannelDeclaration, ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import { ensure } from '@agent-mesh/kernel/errors'

/**
 * 先推哪个聊天渠道；返回空表示直接发个人对话。选中的渠道没启用或发送失败时也回落到那里。
 * 只管助理主动说的话。系统提醒、任务失败和决策卡不经此路由，用户轮次的回复固定回原渠道。
 */
export function pushFirst(declarations: readonly AssistantChannelDeclaration[], push?: string, direct?: ChannelRef): AssistantChannelDeclaration | undefined {
  if (!push || push === direct?.kind) return
  const found = declarations.find((d) => d.id === push)
  ensure(found?.ownerRef, `automation.assistant.push requires a channel with an owner chat: ${push}`)
  return found
}
