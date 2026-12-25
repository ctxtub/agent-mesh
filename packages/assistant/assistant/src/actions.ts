import type { ChannelRef } from '@agent-mesh/contracts/assistant-channel'
import type { InputQuestion } from '@agent-mesh/contracts/commands'
import { ensure, MeshError, object, str } from '@agent-mesh/kernel/errors'

export interface Action {
  channel?: ChannelRef
  id: string
  workId?: string
  kind: 'proposal' | 'recovery' | 'question' | 'approval'
  title: string
  brief: string
  createdAt: number
  questions: InputQuestion[]
  approvalId?: string
  delegationRef?: string
  timestamp?: string
  answers?: Record<string, unknown>
  answeredAt?: number
  answeredBy?: 'user'
  failure?: string
}
export function answerText(action: Action, raw: unknown) {
  if (!object(raw)) throw new MeshError(-32602, '答案必须是对象')
  ensure(Object.keys(raw).length === action.questions.length, '请逐题回答')
  return action.questions
    .map((q) => {
      ensure(Object.hasOwn(raw, q.id), '缺少答案')
      const value = raw[q.id]
      let text: string
      if (q.kind === 'text') {
        text = str(value, 'answer', 4000)
        ensure(text.trim(), '填写答案不能为空')
      } else if (q.kind === 'approval') {
        if (!object(value) || typeof value.approve !== 'boolean' || Object.keys(value).some((k) => !['approve', 'reason'].includes(k)))
          throw new MeshError(-32602, '审批答案无效')
        text = (value.approve ? '同意' : '拒绝') + (value.reason === undefined ? '' : `（${str(value.reason, 'reason', 4000)}）`)
      } else {
        const ids = q.kind === 'multi' ? value : [value]
        if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw new MeshError(-32602, '选择无效')
        text = ids
          .map((id) => {
            const opt = 'options' in q && q.options.find((o) => o.id === id)
            if (!opt) throw new MeshError(-32602, '选项无效')
            return opt.label
          })
          .join('、')
      }
      return `${q.prompt} → ${text}`
    })
    .join('\n')
}
