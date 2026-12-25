/** 对话轮次与历史的形状，以及给模型和页面看的文字。 */
import type { ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import { fileLines, hidePaths, type PublicFile, sentFiles, shownInput, type TurnFile, turnFiles } from './attachments.ts'
import type { TurnProcess } from './process.ts'
import type { Item, Origin } from './work.ts'

/** 排队或处理中的用户轮次，只在内存。写入历史的同一步移除。 */
export interface LiveTurn {
  id: string
  input: string
  files?: TurnFile[]
  at: number
  channel?: ChannelRef
  state: 'queued' | 'running' | 'stopped'
  partial?: string
  process?: TurnProcess
  /** 直接答复待决策卡期间不能停：答复已经在提交。 */
  locked?: boolean
  controller: AbortController
}
export interface Turn {
  channel?: ChannelRef
  id: string
  origin: Origin
  /** 通话记录、网页决策卡提醒、系统直接发给用户的通知；其余后台轮次看 origin。 */
  kind?: 'call' | 'decision' | 'notice'
  input: string
  /** 用户发来的附件，路径不进公开视图。 */
  files?: TurnFile[]
  /** 助理在这一轮发给用户的附件。 */
  sent?: TurnFile[]
  /** 本人中途停止。 */
  stopped?: boolean
  reply: string
  at: number
  quiet: boolean
  direct?: boolean
  failed?: boolean
  /** 大脑确认本轮输入已写入主会话；失败轮据此判断，不进公开视图。 */
  recorded?: boolean
  reason?: string
  /** 回流轮次的条目带事件编号，巡查和定时轮次只有标题与摘要。 */
  card?: { title: string; items: (Item | { title: string; text: string })[] }
  /** 处理过程的步数；过程本身另存 assistant-process。 */
  steps?: number
  /** 主动回复没有推送的原因：安静时段、模型选择静默，或急事没有推送成功（随后会重试）。 */
  notPushed?: 'quiet-hours' | 'quiet' | 'failed'
  /** 推送结果不确定，用户可能没收到；不进公开视图。 */
  unsure?: boolean
  /** 这一轮说的是收件箱里的哪几条，不进公开视图。 */
  notices?: { id: string; title: string; source: string }[]
  /** 主动回复实际推到了哪个会话；推到群里或没送达时为空，不进公开视图。 */
  pushedTo?: ChannelRef
  /** 耗时统计字段，只供离线统计，不进公开视图。queueMs、blockedBy 仅用户轮次有。 */
  queueMs?: number
  elapsedMs?: number
  blockedBy?: Blocker
}
/** 占住队列的任务：轮次按来源；凌晨压缩记 compact，决策卡投递等其他非轮次任务记 other。 */
export type Blocker = Origin | 'compact' | 'other'
export interface History {
  turns: Turn[]
  updatedAt: number
  compactedAt?: number
  compactAttemptAt?: number
  lastSuccessAt?: number
  lastFailureAt?: number
  failures?: number
}
/** 交给模型的本轮原话：文字后逐个附件一行，写法与文字渠道一致。 */
export function said(turn: Pick<Turn, 'input' | 'channel' | 'files'>) {
  return [turn.input, ...fileLines(turn)].filter((line) => line.trim()).join('\n')
}
/** 这一轮发来的图片，网页附件和渠道消息都算。 */
export const turnImages = (turn: Pick<Turn, 'input' | 'channel' | 'files'>) =>
  turnFiles(turn)
    .filter((file) => file.kind === 'image')
    .map((file) => file.path)
export const turnEvents = (t: Turn): Item[] => (t.origin === 'backflow' ? ((t.card?.items ?? []) as Item[]) : [])
export function turnTitle(t: Turn) {
  if (t.kind === 'call') return '通话记录'
  if (t.kind === 'decision') return '等你决定'
  if (t.kind === 'notice') return '系统通知'
  return t.origin === 'patrol' ? '巡查' : t.origin === 'schedule' ? '定时任务' : '任务进展'
}
export const turnSource = (t: Turn) => (t.origin === 'user' ? '对话' : turnTitle(t))
/** 公开字段逐项列出。后台轮次的 input 是内部提示词，不给页面。 */
export function publicTurn(t: Turn, channel: { channel?: ChannelRef; channelName?: string }, show: (files: TurnFile[]) => PublicFile[]) {
  const { id, origin, at, reply, quiet, reason, failed, direct, stopped, notPushed, steps } = t
  // 从回复里认出来的可能认错，文件不在就不显示，不写成已过期。
  const sent = quiet && !t.sent ? [] : show(sentFiles(t)).filter((file) => t.sent || !file.expired)
  const base = {
    id,
    origin,
    at,
    reply: hidePaths(reply),
    quiet,
    ...channel,
    ...(reason ? { reason } : {}),
    ...(failed ? { failed } : {}),
    ...(direct ? { direct } : {}),
    ...(stopped ? { stopped } : {}),
    ...(notPushed ? { notPushed } : {}),
    ...(steps ? { steps } : {}),
    ...(sent.length ? { sent } : {}),
  }
  if (origin === 'user') {
    const files = turnFiles(t)
    return { ...base, input: shownInput(t), ...(files.length ? { files: show(files) } : {}) }
  }
  const items = (t.card?.items ?? []).map((i) => ({ ...('workId' in i ? { workId: i.workId } : {}), title: i.title, text: hidePaths(i.text) }))
  return { ...base, card: { title: turnTitle(t), items } }
}
