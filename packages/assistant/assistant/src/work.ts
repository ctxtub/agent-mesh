/** 助理派发任务的台账记录：形状、状态判断和公开视图。 */

import type { ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import { ASSISTANT_OUTCOMES } from '@agent-mesh/contracts/assistant-commands'
import type { Recheck } from './recheck.ts'

/** 一轮对话的来源。 */
export type Origin = 'user' | 'backflow' | 'schedule' | 'patrol'
export interface Item {
  workId: string
  title: string
  text: string
  eventId: string
  /** 用户交代的事有了结果，必须回复用户。 */
  userResult: boolean
  /** 执行方写的依据，只给模型对照验收要求，不进公开视图。 */
  evidence?: string
}
export type DispatchStatus = 'dispatching' | 'accepted' | 'verifying' | 'not-submitted'
export interface PublicWork {
  id: string
  title: string
  brief: string
  state: Exclude<Work['state'], 'dispatching'>
  createdAt: number
  updatedAt: number
  conclusion?: string
  taskId?: string
  /** 交给谁办，形如 `cloud-primary/claude`。 */
  executor?: string
  timeline: { at: number; text: string }[]
  dispatchStatus?: DispatchStatus
  /** 等待复查的时间与要看的内容。 */
  recheck?: Recheck
}
/** 派发意图：先于发送落库，重启后据此对账。 */
export interface DispatchMeta {
  /** 操作键；查委派和识别重复提交都靠它。 */
  key: string
  operation: 'work_create' | 'work_continue' | 'work_recheck'
  target: string
  at: number
  scope: string
}
export interface Work {
  channel?: ChannelRef
  id: string
  title: string
  brief: string
  origin: Origin
  delegationRef: string
  conversation: string
  to: string
  state: 'dispatching' | 'running' | 'waiting' | 'rechecking' | 'done' | 'failed' | 'canceled' | 'unknown'
  createdAt: number
  updatedAt: number
  taskId?: string
  conclusion?: string
  timeline: { at: number; text: string }[]
  stalledAt?: number
  wakeCount: number
  activity?: number
  pendingId?: string
  answer?: string
  events: Item[]
  dispatch?: DispatchMeta
  /** 重启对账最近一次结论的幂等标记（内部字段，不进入公开视图）。 */
  reconcile?: string
  /** 巡查直接办理的用户待办编号；结果必须告诉用户。 */
  todoId?: string
  recheck?: Recheck
  /** 连续复查次数，用户亲自续派后清零。 */
  recheckCount?: number
  /** 已经发给用户的文件，再汇报时不重复发，用户亲自续派后清掉。 */
  sentFiles?: string[]
  /** 看结果时已经让它补过一次，用户亲自续派后清掉。 */
  supplemented?: boolean
  /** 最近一次已应用回执的委派状态与时间戳（内部字段，不进入公开视图）。 */
  receipt?: { state?: string; at?: string }
}
export const DISPATCH_PENDING_CONCLUSION = '派发待核对：尚未确认任务是否已派发，请勿重复提交'
const DISPATCH_IN_FLIGHT_CONCLUSION = '正在派发，请勿重复提交，可稍后查看'
export const RECEIPT_UNKNOWN_CONCLUSION = '结果待核对：暂时无法确认执行结果，系统未自动重发，请勿重复提交'
export const DISPATCH_UNWRITTEN_CONCLUSION = '未派发，可重新提交'
export function isDispatching(w: { state?: unknown }): boolean {
  return w.state === 'dispatching'
}
export function hasDelegationRef(w: { delegationRef?: unknown }): boolean {
  return typeof w.delegationRef === 'string' && w.delegationRef.trim().length > 0
}
export const WORK_RESULTS: Partial<Record<Work['state'], string>> = { done: '已完成', failed: '已失败', canceled: '已取消', unknown: '结果待核对' }
const TERMINAL_WORK_STATES = new Set<Work['state']>(ASSISTANT_OUTCOMES)
export type EndedState = (typeof ASSISTANT_OUTCOMES)[number]
export function isTerminalWorkState(state: Work['state']): boolean {
  return TERMINAL_WORK_STATES.has(state)
}
/** 验收要求单独填，这里并到任务说明末尾，执行方和收结果的一方看到的是同一份。 */
export function withAcceptance(brief: string, acceptance?: string) {
  const text = acceptance?.trim()
  return text ? `${brief}\n验收：${text}` : brief
}
/** 任务说明末尾写的验收要求。 */
export function acceptanceOf(brief: string): string | undefined {
  const lines = brief.split(/\r?\n/)
  const from = lines.findLastIndex((line) => /^[\s*#>-]*验收[\s*]*[：:]/.test(line))
  if (from < 0) return
  const text = lines
    .slice(from)
    .join('\n')
    .replace(/^[\s*#>-]*验收[\s*]*[：:][\s*]*/, '')
    .trim()
  return text.slice(0, 600) || undefined
}
/** 公开视图。还没拿到委派引用的任务对外都是结果未知，结论写明是正在派发还是待核对。 */
export function publicWork(w: Work, dispatchStatus?: DispatchStatus): PublicWork {
  const { id, title, brief, createdAt, updatedAt, taskId, timeline, recheck } = w
  return {
    id,
    title,
    brief,
    state: w.state === 'dispatching' ? 'unknown' : w.state,
    createdAt,
    updatedAt,
    conclusion: w.state !== 'dispatching' ? w.conclusion : dispatchStatus === 'dispatching' ? DISPATCH_IN_FLIGHT_CONCLUSION : DISPATCH_PENDING_CONCLUSION,
    taskId,
    ...(w.to ? { executor: w.to } : {}),
    timeline,
    ...(recheck ? { recheck } : {}),
    ...(dispatchStatus ? { dispatchStatus } : {}),
  }
}
