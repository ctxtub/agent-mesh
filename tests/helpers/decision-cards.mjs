// provenance: synthetic — 在审批夹具上建建议卡、恢复卡和执行方提问卡，并读回每张卡实际提交的选项。
import { CARD_OPTIONS } from '../fixtures/approval-intents.mjs'
import { CHANNELS, harness } from './approval-harness.mjs'

// ask 是执行方用 request_input 发来的审批题：卡是提问卡，题目是审批题。
const PROMPTS = { ask: '可以发布吗？', single: '怎么发布？', multi: '用什么方式通知？', text: '版本号和时间？' }

export function cardHarness(t, options) {
  const h = harness(t, options)
  const sends = []
  // 下一次派发返回的卡种；缺省为普通的已受理。
  let next
  let n = 0
  h.p.send = async (args) => {
    sends.push(args)
    const kind = next
    next = undefined
    const id = ++n
    const base = { delegationRef: 'delegation:' + id, conversation: 'c' + id }
    if (!kind) return { ...base, disposition: 'pending' }
    if (kind === 'approval') {
      return {
        ...base,
        disposition: 'auth-required',
        task: {
          id: 't' + id,
          status: { state: 'TASK_STATE_AUTH_REQUIRED', timestamp: '2026-12-18T02:00:00Z' },
          metadata: { approval: { id: 'approval-' + id, message: '批准发布？' } },
        },
      }
    }
    const question = {
      id: 'q',
      kind: kind === 'ask' ? 'approval' : kind,
      prompt: PROMPTS[kind],
      ...(CARD_OPTIONS[kind] ? { options: CARD_OPTIONS[kind].map((label, i) => ({ id: 'o' + i, label })) } : {}),
    }
    return {
      ...base,
      disposition: 'input-required',
      task: { id: 't' + id, status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-12-18T02:00:00Z' }, metadata: { mesh: { questions: [question] } } },
    }
  }
  h.sends = sends
  h.add = async (kind, title = '整理' + '甲乙丙'[h.cards().length]) => {
    h.advance(1)
    if (kind === 'proposal') h.a.ledger.action('proposal', title, '整理旧待办' + title)
    else {
      next = kind === 'recovery' ? undefined : kind
      const work = await h.a.ledger.dispatch(title, '测试' + title)
      if (kind === 'recovery') {
        const w = h.a.ledger.work(work.id)
        w.state = 'unknown'
        h.a.ledger.save(w)
        h.a.ledger.action('recovery', title, '上次被中断，要继续吗', w.id)
      }
    }
    await h.a.idle()
    h.advance(1)
  }
  // 巡查轮次用 work_propose 提卡并说一句话，回复推到哪里看夹具的设置。
  h.patrol = async (titles, said) => {
    const round = { id: 'round', text: '巡查', trigger: 'slot', items: [], failures: [] }
    const original = Object.getOwnPropertyDescriptor(h.a.patrol, 'flight')
    const finish = h.a.patrol.finish
    Object.defineProperty(h.a.patrol, 'flight', { configurable: true, get: () => round })
    h.a.patrol.finish = () => {}
    let done = false
    h.hooks.model = async () => {
      if (done) return { content: said, toolCalls: [] }
      done = true
      return {
        content: '',
        toolCalls: titles.map((title, i) => ({
          id: 'p' + i,
          type: 'function',
          function: { name: 'work_propose', arguments: JSON.stringify({ title, brief: '整理旧待办' + title }) },
        })),
      }
    }
    await h.a.run({ id: round.id, input: round.text, origin: 'patrol', round })
    await h.a.idle()
    h.hooks.model = null
    h.a.patrol.finish = finish
    if (original) Object.defineProperty(h.a.patrol, 'flight', original)
    else delete h.a.patrol.flight
    h.advance(1)
  }
  // 每张卡实际提交的「序号:选项」；宿主收到过多次会出现在 approvals、inputs、sends 里另行核对。
  h.picked = () =>
    h.cards().flatMap((card, i) => {
      if (!card.answers) return []
      const q = card.questions[0]
      const value = card.answers[q.id]
      const label =
        q.kind === 'approval'
          ? value.approve
            ? '同意'
            : '拒绝'
          : q.kind === 'text'
            ? value
            : [value]
                .flat()
                .map((id) => q.options.find((o) => o.id === id).label)
                .join('、')
      return [`${i}:${label}`]
    })
  h.toolCall = (i, pick, quote, id = 'd' + i) => {
    const [index, label] = [Number(pick.slice(0, pick.indexOf(':'))), pick.slice(pick.indexOf(':') + 1)]
    const kind = h.cards()[index].questions[0].kind
    const choices = kind === 'text' ? {} : { choices: label.split('、') }
    return { id, type: 'function', function: { name: 'decision_answer', arguments: JSON.stringify({ code: h.code(index), ...choices, quote }) } }
  }
  // 模型在同一轮里按顺序调用给定工具，记下每次返回，最后回一句话。
  h.model = (calls, reply = '好的') => {
    const results = []
    let step = 0
    h.hooks.model = async (messages) => {
      const last = messages.at(-1)
      if (last.role === 'tool') results.push(JSON.parse(last.content))
      const call = calls[step++]
      return call ? { content: '', toolCalls: [call] } : { content: reply, toolCalls: [] }
    }
    return results
  }
  h.contact = async (entry) => {
    if (CHANNELS[entry]) await h.say(entry, '你好')
  }
  return h
}
