import type { InputQuestion } from '@agent-mesh/contracts/commands'
import type { Action } from './actions.ts'

// 决策卡答复的文字解析与判定。渠道短句、网页短句和 decision_answer 共用，避免各入口口径分叉。

export function labels(q: InputQuestion) {
  return 'options' in q ? q.options.map((o) => o.label) : ['同意', '拒绝']
}

const CHOICE = /^(?:我)?(?:选择|选|就选)?(?:第)?([12一二])(?:个|项)?$/
const compact = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[。!]+$/, '')
// 比对选项标签时忽略空白、全半角和句末标点。
const bare = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[。.!?~…,、;:]+$/, '')
const NUMBER = '(?:第)?(?:\\d+|[一二三四五六七八九十])(?:个|项)?'
const NUMBERS = new RegExp(`^(?:我)?(?:选择|选|就选)?${NUMBER}(?:[,、和]${NUMBER})*$`)
/** 原话只是编号，没有说出选哪一项的内容。 */
export const isNumberOnly = (text: string) => NUMBERS.test(bare(text))

const VAGUE = /^(?:我)?(?:可以|行|好|好的|嗯|嗯嗯|是|是的|对|对的|没问题|要|不要|不用|不行|算了|ok|okay|yes|no|sure)(?:了|吧|啊|呀|的)?$/i
/** 原话只是一句泛泛的应答，离开上文看不出在回答什么；本身就是选项标签的除外。 */
export const isVagueReply = (q: InputQuestion, text: string) => VAGUE.test(bare(text)) && labelIndex(q, text) < 0

export function parseAnswer(q: InputQuestion, raw: string) {
  const text = raw.trim()
  if (q.kind === 'text') return text && text.length <= 4000 ? text : undefined
  if (q.kind === 'approval') {
    // 只接受整句明确表态。条件、反问和引用交给对话解释，不猜测授权。
    const intent = compact(text)
    if (
      /^(?:我)?(?:同意|批准|确认通过|允许|可以)(?:了)?(?:,?(?:继续执行|发布|执行|继续)吧?)?$/.test(intent) ||
      /^(?:继续执行|执行吧|按计划执行|按原方案执行)$/.test(intent)
    )
      return { approve: true }
    if (/^(?:我)?(?:不同意|拒绝|不批准|不允许|不通过|不要执行|不要发布|拒绝执行|拒绝发布)$/.test(intent)) return { approve: false }
    const choice = CHOICE.exec(intent)
    if (choice) return { approve: '1一'.includes(choice[1]) }
  }
  const choices = labels(q)
  const indices = /^\d+(?:\s*[,，]\s*\d+)*$/.test(text) ? text.split(/[,，]/).map((n) => Number(n) - 1) : [choices.indexOf(text)]
  if (indices.some((i) => i < 0 || i >= choices.length)) {
    const exact = choices.indexOf(text)
    if (exact < 0) return
    indices.splice(0, indices.length, exact)
  }
  if (new Set(indices).size !== indices.length) return
  if (q.kind !== 'multi' && indices.length !== 1) return
  if (q.kind === 'approval') return { approve: indices[0] === 0 }
  if ('options' in q) {
    const ids = indices.map((i) => q.options[i].id)
    return q.kind === 'multi' ? ids : ids[0]
  }
}

/** 原话只是同意、拒绝、编号或某个选项，没说是哪件事。 */
export const isShortReply = (q: InputQuestion, text: string) =>
  parseAnswer(APPROVAL, text) !== undefined || (q.kind !== 'text' && (labelIndex(q, text) >= 0 || parseAnswer(q, text) !== undefined))

/** `答复 卡号 答案`，或省略「答复」的 `卡号 答案`。 */
export const CODED_REPLY = /^(答复\s+)?([a-f0-9-]{10})\s+([\s\S]+)$/
export const APPROVAL: InputQuestion = { kind: 'approval', id: 'decision', prompt: '' }
export const cardCode = (a: Action) => a.id.slice(0, 10)
/** 要用户审批的卡：题目里有审批题就算，不看卡从哪里来。执行方发来的提问卡也可能是审批。 */
export const asksApproval = (a: Action) => a.questions.some((q) => q.kind === 'approval')
/** 整张卡就是一道审批题，可以用一句「同意」作答。 */
export const isApprovalCard = (a: Action) => a.questions.length === 1 && a.questions[0].kind === 'approval'

/** 消息到达早于卡片在本入口送达。语音没有到达时间；deliveredAt 缺省表示本入口尚未送达。 */
export function beforeDelivery(arrivedAt: number | undefined, deliveredAt: number | undefined) {
  return arrivedAt !== undefined && (deliveredAt === undefined || arrivedAt < deliveredAt)
}

function labelIndex(q: InputQuestion, said: string) {
  if (q.kind === 'text') return -1
  return labels(q).findIndex((label) => bare(label) === bare(said))
}

/** 模型给的选项标签换成提交值。 */
function chosen(q: InputQuestion, choices: string[] = []): { value: unknown } | { refusal: string } {
  const all = labels(q)
  const available = `可用选项：${all.map((label) => `「${label}」`).join('、')}`
  if (!choices.length) return { refusal: `请在 choices 里填本人选中的选项。${available}` }
  const indices = choices.map((c) => (all.includes(c) ? all.indexOf(c) : labelIndex(q, c)))
  if (indices.some((i) => i < 0)) return { refusal: `没有这个选项，本次未提交。${available}` }
  if (new Set(indices).size !== indices.length || (q.kind !== 'multi' && indices.length !== 1))
    return { refusal: `这张卡${q.kind === 'multi' ? '的选项不能重复' : '只能选一项'}，本次未提交。${available}` }
  if (q.kind === 'approval') return { value: { approve: indices[0] === 0 } }
  const ids = 'options' in q ? indices.map((i) => q.options[i].id) : []
  return { value: q.kind === 'multi' ? ids : ids[0] }
}

export interface AnswerClaim {
  /** 未答且对本入口可见的目标卡。 */
  card: Action | undefined
  /** 本人本轮整条消息或本话轮字幕。 */
  said: string
  /** 选项标签；审批为「同意」或「拒绝」。文字题忽略。 */
  choices?: string[]
  /** 短句可能指向的卡。 */
  candidates: Action[]
  /** 全部卡号，用于认出原话带的卡号。 */
  codes: string[]
  arrivedAt?: number
  deliveredAt?(card: Action): number | undefined
}

/** 能否凭本人这句话提交这张卡；能则给出提交值，不能则给出原因供模型向本人澄清。 */
export function judgeAnswer({ card, said, choices, candidates, codes, arrivedAt, deliveredAt }: AnswerClaim): { value: unknown } | { refusal: string } {
  const refuse = (refusal: string) => ({ refusal })
  if (!card) return refuse('卡片已变化，请重新确认')
  if (card.questions.length !== 1)
    return refuse(`这张卡有多题，本次未提交。请告诉本人按题目顺序每行答一题：回复「答复 ${cardCode(card)} 第一题答案」并换行续写，或在控制台作答`)
  const q = card.questions[0]
  const text = said.normalize('NFKC').trim()
  if (!text) return refuse('请确认本轮本人原话')
  const lower = text.toLowerCase()
  const named = codes.filter((code) => lower.includes(code))
  // 本人写出卡号说明看过这张卡，本入口没有送达记录时按建卡时间比较。
  const early = (a: Action) => beforeDelivery(arrivedAt, deliveredAt?.(a) ?? (named.includes(cardCode(a)) ? a.createdAt : undefined))
  if (early(card)) return refuse('这张卡在本人发出这句话之后才送达，本次未提交。请本人看过卡片后再答复一次')
  if (named.length && !named.includes(cardCode(card))) return refuse('本人原话里的卡号不是这张卡，本次未提交。请向本人确认要答复哪一项')
  if (q.kind === 'text' && said.trim().length > 4000) return refuse('本人原话超过 4000 字，本次未提交。请本人缩短后再说一次')
  const pick = q.kind === 'text' ? { value: said.trim() } : chosen(q, choices)
  if ('refusal' in pick) return pick
  const coded = CODED_REPLY.exec(text)
  const body = coded ? coded[3] : text
  const word = (parseAnswer(APPROVAL, body) as { approve: boolean } | undefined)?.approve
  const opposite = () => refuse(`提交方向与本人原话相反，本次未提交。本人说的是${word ? '同意' : '拒绝'}；不确定时请本人重新说明同意还是拒绝`)
  if (q.kind === 'approval') {
    if (word !== undefined && (pick.value as { approve: boolean }).approve !== word) return opposite()
  } else if ('options' in q) {
    const exact = q.options[labelIndex(q, body)]?.id
    let expected: unknown = exact === undefined ? parseAnswer(q, body) : q.kind === 'multi' ? [exact] : exact
    // 建议卡、恢复卡的两项是一正一反，同意或拒绝的短句只能落在对应一侧。
    if (expected === undefined && word !== undefined && (card.kind === 'proposal' || card.kind === 'recovery')) expected = q.options[word ? 0 : 1]?.id
    if (expected !== undefined && [expected].flat().join('\n') !== [pick.value].flat().join('\n'))
      return refuse('提交的选项与本人原话不一致，本次未提交。请向本人确认选哪一项')
  }
  if (coded) return pick
  const fits = (a: Action) => {
    const other = a.questions[0]
    return other.kind !== 'text' && (labelIndex(other, body) >= 0 || (other.kind !== 'approval' && parseAnswer(other, body) !== undefined))
  }
  if (word === undefined && !candidates.some((a) => a.questions.length === 1 && fits(a))) return pick
  const rivals = candidates.filter((a) => {
    if (a.id === card.id || a.questions.length !== 1 || early(a)) return false
    // 文字题任何话都能答，只在目标也是文字题时才算竞争者。
    if (q.kind === 'text') return true
    if (isApprovalCard(a)) return word !== undefined
    // 「同意」这类话不是任何一张选择卡的选项时，每张都可能是它指的那张。
    return fits(a) || (word !== undefined && q.kind !== 'approval' && labelIndex(q, body) < 0 && a.questions[0].kind !== 'text')
  })
  if (rivals.length) return refuse('有多张待决策卡都能用这句话作答，本人没有指明是哪一项，本次未提交。请列出事项并请本人说明是哪一项，或带卡号答复')
  return pick
}
