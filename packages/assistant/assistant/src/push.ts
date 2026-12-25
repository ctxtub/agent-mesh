/** 助理主动推送：默认发到个人对话；配置了先推的聊天渠道时先推那里，失败再回落。 */

import type { AssistantChannelDeclaration, ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import type { NoticeChannels } from '@agent-mesh/contracts/commands'
import { reasonOf } from '@agent-mesh/kernel/errors'
import { sanitize } from '@agent-mesh/kernel/redact'
import { DIRECT, type DirectPush } from '@agent-mesh/notify'
import type { ChannelQuestions } from './channel-questions.ts'
import type { AssistantPorts } from './ports.ts'
import { pushFirst } from './push-route.ts'

const PUSH_ERROR_CHARS = 200
const TEXT_CHARS = 4000
/** 直推失败的诊断；消息只含渠道显示名，原因放在 cause。 */
export class PushFallbackError extends Error {}

/** 推送结果：to 是推到了哪个会话，推到群里时为空；failed 表示用户肯定没收到，unsure 表示不确定有没有送到。 */
export interface Pushed {
  to?: ChannelRef
  failed: boolean
  unsure?: boolean
}

export class ProactivePush {
  readonly #first: AssistantChannelDeclaration | undefined
  constructor(
    private readonly p: AssistantPorts,
    private readonly questions: ChannelQuestions,
  ) {
    this.#first = pushFirst(p.declarations ?? [], p.config.push, p.direct)
  }

  /** 写进提示词的推送去向。 */
  rule() {
    const place = this.#place()
    return this.#first ? `主动回复先推${this.#first.name}，失败时改发${place}。` : `主动回复发到${place}。`
  }

  /**
   * 推送一条主动回复。失败只报告，不影响轮次。插话由通知服务告诉 ChannelQuestions。
   * 说的是收件箱里的急事时不退到群里，那里已有原文。
   */
  async send({ turnId, reply, urgent, alert }: { turnId: string; reply: string; urgent: boolean; alert: boolean }): Promise<Pushed> {
    try {
      const text = [...reply].slice(0, TEXT_CHARS).join('')
      const speech = { text, urgency: urgent ? ('urgent' as const) : ('normal' as const), dedupeKey: `assistant:${turnId}`, backup: !alert }
      const first = this.#first
      if (!first) return this.#arrived(await this.p.speak?.(speech))
      // 先推的结果随同一条通知记录落盘，失败时回落。
      const pushed = await this.#direct(first, text)
      const to = this.#ownerRef(first)
      if (pushed.state === 'failed')
        this.p.report(new PushFallbackError(`${first.name}推送失败，改发${this.#place()}`, { cause: new Error(pushed.error) }), '通知')
      else if (to) this.questions.spoke(to)
      const receipt = await this.p.speak?.({ ...speech, direct: pushed })
      return pushed.state === 'failed' ? this.#arrived(receipt) : { to, failed: false }
    } catch (e) {
      this.p.report(e, '通知')
      return { failed: true }
    }
  }

  /** 结果不确定的也算，用户可能已经看到。先推的渠道只有失败才会走到这里，不影响判断。 */
  #arrived(receipt: NoticeChannels = {}): Pushed {
    const maybe = (state?: string) => state === 'sent' || state === 'unknown'
    const states = Object.values(receipt)
    return {
      ...(maybe(receipt[DIRECT]) ? { to: this.p.direct } : {}),
      failed: !states.some(maybe),
      unsure: !states.includes('sent') && states.includes('unknown'),
    }
  }

  #owner(to: AssistantChannelDeclaration) {
    const settings = this.p.config.channels?.[to.id]
    return { enabled: settings?.enabled, ref: settings && to.ownerRef?.(settings) }
  }

  /** 失败原因脱敏、去掉本人标识、最多 200 字，不含正文；未启用时固定写「<渠道>渠道未启用」。 */
  async #direct(to: AssistantChannelDeclaration, text: string): Promise<DirectPush> {
    const { enabled, ref } = this.#owner(to)
    const client = this.p.channels?.get(to.id)
    if (!enabled || !ref || !client) return { channel: to.id, state: 'failed', error: `${to.name}渠道未启用` }
    try {
      await client.send({ kind: to.id, ref }, text)
      return { channel: to.id, state: 'delivered' }
    } catch (error) {
      const raw = sanitize(reasonOf(error)).split(ref).join('[用户]')
      return { channel: to.id, state: 'failed', error: [...raw].slice(0, PUSH_ERROR_CHARS).join('') || `${to.name}发送失败` }
    }
  }

  #ownerRef(to: AssistantChannelDeclaration): ChannelRef | undefined {
    const { ref } = this.#owner(to)
    return ref ? { kind: to.id, ref } : undefined
  }

  /** 主动回复发到哪里：个人对话，或者没有配置个人对话时的群。 */
  #place() {
    const { direct, outlet, declarations } = this.p
    const name = declarations?.find((d) => d.id === (direct?.kind ?? outlet))?.name
    if (!name) return '通知'
    return direct ? `${name}个人对话` : `${name}群`
  }
}
