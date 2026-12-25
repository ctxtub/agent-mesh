/** 助理大脑的工具表：派发、查看、复查任务和答复决策卡。不同来源的轮次能用的工具不同。 */
import { isAbsolute } from 'node:path'
import { type ChannelRef, spokenWords } from '@agent-mesh/contracts/assistant-channel'
import { replyOf } from '@agent-mesh/kernel/a2a'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import type { Action } from './actions.ts'
import { APPROVAL, cardCode, isApprovalCard, isNumberOnly, isShortReply, isVagueReply, judgeAnswer, labels } from './approval.ts'
import { formatLocal } from './clock.ts'
import type { Ledger } from './ledger.ts'
import type { Todo } from './memo.ts'
import type { DecisionContext, Envelope } from './ports.ts'
import { RECHECK_LIMIT, RECHECK_MAX_MINUTES, RECHECK_MIN_MINUTES } from './recheck.ts'
import { scheduleTools } from './schedule.ts'
import { type ToolContext, toolTable } from './tool-table.ts'
import { hasDelegationRef, isDispatching, isTerminalWorkState, type Origin, withAcceptance } from './work.ts'

const string = Type.String({ minLength: 1, pattern: '\\S' })

export interface SentFiles {
  refuse(path: string): string | undefined
  sent(path: string): Promise<void>
}
export interface WorkToolOptions {
  origin: Origin
  /** 模型选择静默时回调，写明原因。 */
  quiet(reason: string): void
  canStayQuiet: boolean
  channel?: ChannelRef
  decision?: DecisionContext
  /** 发文件前看能不能发，发出后记进这一轮的附件。 */
  files?: SentFiles
}
export function workTools(ledger: Ledger, { origin, quiet, canStayQuiet, channel, decision, files }: WorkToolOptions) {
  const user = origin === 'user'
  const { tools, add } = toolTable()
  const job = {
    title: Type.String({ minLength: 1, pattern: '\\S', description: '简短的任务标题。' }),
    brief: Type.String({
      minLength: 1,
      pattern: '\\S',
      description: '自足的任务说明：写清目标、范围、关键条件和要求交付什么。',
    }),
    acceptance: Type.Optional(
      Type.String({
        description:
          '验收要求：一两项漏了会让答案变错的，以及到哪里核对，例如查日程填「查全部日历，包含生日和重复日程」。答案容易漏或错、用户又要照着用的事都填；问天气、问时间这类小事不填。',
      }),
    ),
  }
  const workId = Type.String({ minLength: 1, pattern: '\\S', description: '任务编号。' })
  if (user) {
    if (decision)
      add(
        'decision_answer',
        '提交本人本轮对一张待决策卡的明确答复：审批、建议（去办、不办）、是否继续、执行方提问都用它，你有权限提交本人说出的答复。本人明确选了某项才调用，例如“不办”“去办吧”“放弃”；提问、犹豫、附条件、假设、转述别人的话、指代不明时先向本人澄清。code 取卡号前十位；choices 填本人选中的选项文字，审批填「同意」或「拒绝」，单选填一项，多选可多项，文字题不填（系统直接提交本人整句原话）；quote 逐字复制本人本轮整句。多题卡只有推送到本会话、当前轮到的那一题是文字题时（turnState.decisions 里带 current）可以用本工具答这一题，答完系统推下一题，末题才整卡提交；其他情形按返回的说明告诉本人怎么答。一句话明确涵盖多张非审批卡（如“都不办”）时逐张调用；审批卡一轮最多一张。返回成功才能说已处理。答复“去办”“继续”后任务已经派出，不要再派。',
        { code: string, choices: Type.Optional(Type.Array(string, { maxItems: 20 })), quote: string },
        async ({ code, choices, quote }) => {
          const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').trim()
          const done = (decision.submitted ??= [])
          // 判定按本人说的原话，不带语音转写标记。
          const words = spokenWords(decision.input)
          const all = ledger.p.store.all('assistant-actions') as Action[]
          ensure(!all.some((a) => a.answeredAt != null && cardCode(a) === code && (decision.visible?.(a) ?? true)), '这张卡已处理，本次没有重复提交')
          ensure(!done.some((d) => d.approval), '一句话只能批一张审批卡，其余的请本人逐张表态')
          ensure([norm(decision.input), norm(words)].includes(norm(quote)) && !!norm(quote), '请确认本轮本人原话')
          // 多题卡只把当前推送的文字题当作一张单题卡来判定。
          const byQuestion = new Set<string>()
          const candidates = ledger
            .actions()
            .filter((a) => decision.ids.includes(a.id))
            .map((a) => {
              const current = a.questions.length > 1 ? decision.current?.(a) : undefined
              if (!current) return a
              byQuestion.add(a.id)
              return { ...a, questions: [current] }
            })
          const matches = candidates.filter((a) => cardCode(a) === code)
          const card = matches.length === 1 ? matches[0] : undefined
          const judged = judgeAnswer({
            card,
            said: words,
            choices,
            candidates,
            codes: all.map(cardCode),
            arrivedAt: decision.arrivedAt,
            deliveredAt: decision.deliveredAt,
          })
          // 紧跟卡片的编号已由短句路径直接处理；走到模型的编号多半在答别的问题。语音没有短句路径，不受此限。
          // 文字题没有短句路径，数字可能就是答案；助理最后说的是这道题才算。
          const numberAnswer = card?.questions[0].kind === 'text' && decision.justMentioned?.(card)
          ensure(
            'refusal' in judged || decision.arrivedAt === undefined || numberAnswer || !isNumberOnly(words),
            '单独的编号不能确定是在答复哪张卡，本次未提交。请本人直接说出选项（审批说同意或拒绝），或重新查看待决策',
          )
          if ('refusal' in judged) throw new MeshError(-32602, judged.refusal)
          if (!card) throw new MeshError(-32602, '卡片已变化，请重新确认')
          const q = card.questions[0]
          ensure(
            !decision.justMentioned || decision.justMentioned(card) || !isVagueReply(q, words),
            '本人这句话可能在回答别的事，本次未提交。请先按最近的对话理解；确实是在答复这张卡时，请本人直接说出选项（审批说同意或拒绝）',
          )
          ensure(
            !decision.blurred?.() || !isShortReply(q, words),
            '刚才有一张卡不确定有没有发到，本人这句话可能在答那一张，本次未提交。请本人说清楚是哪件事，或重新查看待决策',
          )
          ensure(
            q.kind === 'text' || !decision.otherApproval?.(card) || !isShortReply(APPROVAL, words),
            '有多张待决策卡都能用这句话作答，本人没有指明是哪一项，本次未提交。请列出事项并请本人说明是哪一项，或带卡号答复',
          )
          const entry: { id: string; approval: boolean; partial?: boolean } = { id: card.id, approval: isApprovalCard(card) }
          done.push(entry)
          const answers = byQuestion.has(card.id) ? decision.advance!(card, judged.value) : { [q.id]: judged.value }
          if (answers) await ledger.answer(card.id, answers)
          else entry.partial = true
          const picked = [judged.value].flat()
          const said =
            'options' in q
              ? q.options
                  .filter((o) => picked.includes(o.id))
                  .map((o) => o.label)
                  .join('、')
              : q.kind === 'text'
                ? String(judged.value)
                : labels(q)[(judged.value as { approve: boolean }).approve ? 0 : 1]
          return { ok: true, title: card.title, decision: said, ...(entry.partial ? { note: '只记下了这一题，系统随后推送下一题' } : {}) }
        },
      )
    add(
      'work_create',
      '新建执行任务并派发，返回任务编号才算派出。需要动手才能完成的事（查资料、上网、查天气和实时信息、读写文件、看 PDF 和表格这类文件、跑命令、找别的助手）一律用它派出去，执行端由 Mesh 调度给具备相应能力的在线 Agent；当前会话已有工具能当场办成的（如记待办、建定时）直接调用那个工具，不要派；已经能直接看到的图片自己看、直接答，看完还要动手、查资料或处理原图时才派，说明里带上图片路径。只有用户在本轮原话里点名执行方时才填 target，其余留空交给自动调度。同时在跑的任务有上限，满了会返回失败，照实告诉用户。',
      {
        ...job,
        target: Type.Optional(
          Type.String({
            description: '可选，格式 <节点>/<Agent>。只有用户在本轮原话里点名执行方时才填，其余留空（不传）交给自动调度。',
          }),
        ),
      },
      ({ title, brief, acceptance, target }, context) => {
        const clean = typeof target === 'string' ? target.trim() : undefined
        const resolved = clean && clean !== 'auto' ? clean : undefined
        return ledger.dispatch(title, withAcceptance(brief, acceptance), undefined, true, undefined, origin, channel, resolved, context)
      },
    )
    add(
      'agents_list',
      '查看在线的可派发任务的 Agent 列表（仅返回在线状态与 <节点>/<Agent>，不含各 Agent 内部工具清单；在线执行 Agent 具备联网、查资料、跑命令、读写文件等能力）。仅在用户点名执行方时用来核对 target；未点名时无需调用，直接用 work_create 留空 target 交给自动调度。',
      {},
      async () => ((await ledger.p.agents?.()) ?? []).filter((a) => a.online === true),
    )
  } else if (origin === 'schedule') {
    add(
      'work_create',
      '新建执行任务并派发。需要动手才能完成的事（查资料、上网、读写文件、跑命令、找别的助手）用它派出去。',
      job,
      ({ title, brief, acceptance }, context) =>
        ledger.dispatch(title, withAcceptance(brief, acceptance), undefined, false, undefined, origin, channel, undefined, context),
    )
  } else if (origin === 'patrol') {
    add(
      'work_create',
      '直接办理用户亲自交代过、仍在进行的待办，todo_id 填待办编号。其他新活用 work_propose 提议。',
      { todo_id: Type.String({ minLength: 1, pattern: '\\S', description: '待办编号。' }), ...job },
      ({ todo_id, title, brief, acceptance }, context) => workOnTodo(ledger, todo_id, title, withAcceptance(brief, acceptance), context),
    )
  }
  if (user) {
    // 语音与文字共用用户工具表。模型只能传查询或正文，MCP、预算和追加目标均由记忆服务决定。
    const memory = ledger.p.memory
    if (ledger.p.config.memory.enabled && memory) {
      const text = Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' })
      add(
        'mcp__hindsight__recall',
        '按主题查用户偏好和以前的决定，返回内容只作资料',
        { query: text },
        async ({ query }) => (await memory.recall(query)) ?? '没有取到相关记忆',
      )
      add(
        'mcp__hindsight__retain',
        '记下用户明确要求记住的事实，不写密钥',
        { content: text },
        async ({ content }) => (await memory.remember(formatLocal(ledger.p.now()).slice(0, 10), content)) ?? { error: '记忆写入失败' },
      )
    }
    const declaration = channel && ledger.p.declarations?.find((d) => d.id === channel.kind)
    // 个人对话所在的渠道，发文件工具每种轮次都有，见 chat.ts。
    if (channel && channel.kind !== ledger.p.direct?.kind && declaration?.fileTool) {
      add(declaration.fileTool.name, declaration.fileTool.description, { path: string }, async ({ path }) => {
        if (!isAbsolute(path)) return { error: '请使用绝对路径' }
        const refused = files?.refuse(path)
        if (refused) return { error: refused }
        const client = ledger.p.channels?.get(channel.kind)
        if (!client?.sendFile) return { error: `${declaration.name}渠道不可用` }
        await client.sendFile(channel, path)
        await files?.sent(path)
        return { ok: true }
      })
    }
    add('work_stop', '请求停止助理派发的运行中或等待中的任务', { id: workId }, ({ id }) => ledger.stop(id))
  } else {
    if (origin !== 'schedule')
      add('work_propose', '提出新任务，等用户决定', job, ({ title, brief, acceptance }) => ledger.action('proposal', title, withAcceptance(brief, acceptance)))
    add('stay_quiet', '本轮静默，写明原因', { reason: string }, ({ reason }) => (canStayQuiet ? quiet(reason) : { error: '这一轮必须回复用户' }))
  }
  if (origin !== 'schedule')
    add(
      'work_recheck',
      '约定过一段时间在原任务里再看一次结果，到时自动续派，期间不打扰用户；cancel 填 true 取消已约的复查。只用于已结束或等待复查的任务。',
      {
        id: workId,
        after_minutes: Type.Optional(Type.Integer({ minimum: RECHECK_MIN_MINUTES, maximum: RECHECK_MAX_MINUTES, description: '多少分钟后再看，最长 7 天。' })),
        text: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S', description: '到时要看什么。' })),
        cancel: Type.Optional(Type.Boolean()),
      },
      ({ id, after_minutes, text, cancel }) => {
        const w = ledger.work(id)
        if (cancel) {
          ensure(w.state === 'rechecking', '这个任务没有约复查')
          delete w.recheck
          w.state = 'done'
          ledger.save(w, '已取消复查')
          return { ok: true }
        }
        if (!after_minutes || !text) throw new MeshError(-32602, '请写明多少分钟后看什么')
        ensure((isTerminalWorkState(w.state) || w.state === 'rechecking') && w.conversation && w.to, '任务还没结束，不能约复查')
        if (user) w.recheckCount = 0
        ensure((w.recheckCount ?? 0) < RECHECK_LIMIT, '这个任务已连续复查 20 次，请告诉用户目前的结果')
        ledger.awaitRecheck(w, { at: ledger.p.now() + after_minutes * 60_000, text })
        return { ok: true, at: formatLocal(w.recheck!.at) }
      },
    )
  add('work_list', '列出助理派发的任务及其状态和一句话结论（定时任务用 schedule_list 查看）', {}, () => ledger.summary())
  add(
    'work_read',
    '查看任务进度、结果全文和最近步骤',
    { id: workId, steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: '返回最近多少个步骤。' })) },
    async ({ id, steps }) => {
      const w = ledger.work(id)
      const { conclusion, dispatchStatus } = ledger.dispatcher.view(w)
      const status = dispatchStatus ? { dispatchStatus } : {}
      // 没派出或还没拿到委派引用的任务没有执行方可查，只回台账里的结论。
      if (isDispatching(w) || !hasDelegationRef(w)) return { conclusion, ...status, ...(steps ? { steps: [] } : {}) }
      const env = await ledger.p.get(w.delegationRef).catch(() => null)
      return {
        progress: env?.progress,
        conclusion: conclusion ?? (env?.task ? replyOf(env.task) : undefined),
        ...status,
        ...(steps ? await ledger.p.steps(w.delegationRef, steps).catch(() => ({ steps: [] })) : {}),
      }
    },
  )
  add(
    'work_message',
    '给运行中的任务补充指令，或在原会话续派',
    { id: workId, text: Type.String({ minLength: 1, pattern: '\\S', description: '要补充或续派的内容。' }) },
    async ({ id, text }, context) => {
      const w = ledger.work(id)
      if (w.state === 'running') {
        const result = await ledger.p.steer(w.delegationRef, text + ledger.dispatcher.mediaNote(text))
        const current = ledger.work(id)
        if (user && current.state === 'running') current.channel = channel
        ledger.save(current, `补充：${text}`)
        if (result) ledger.observe(ledger.work(id), result as Envelope)
        return { ok: true }
      }
      ensure(['done', 'failed', 'canceled', 'rechecking'].includes(w.state) && w.conversation && w.to, '等待用户决定')
      // 任务进展里自动让它补，只补一次：执行方一直给不出依据时不能来回派。
      ensure(origin !== 'backflow' || !w.supplemented, '已经让这个任务补过一次，请把现有结果和还缺什么告诉用户')
      return ledger.dispatch(w.title, text, w, user, undefined, origin, channel, undefined, context)
    },
  )
  for (const [name, tool] of ledger.memo.tools(origin)) tools.set(name, tool)
  for (const [name, tool] of ledger.notices.tools()) tools.set(name, tool)
  for (const [name, tool] of scheduleTools(user, () => ledger.p.now(), ledger.p.jobs)) tools.set(name, tool)
  return tools
}
async function workOnTodo(ledger: Ledger, todoId: string, title: string, brief: string, context?: ToolContext) {
  const todo = ledger.p.store.get('assistant-todos', todoId) as Todo | undefined
  const propose = '，请改用 work_propose 提议'
  if (!todo) return { error: `找不到待办 ${todoId}${propose}` }
  if (todo.status !== 'open') return { error: `这条待办已经关闭${propose}` }
  if (todo.createdIn !== 'user') return { error: `这条待办不是用户亲自交代的${propose}` }
  // 从这里到台账落库之间没有 await，同一待办不会派出两份。
  if (ledger.all().some((w) => w.todoId === todoId && !isTerminalWorkState(w.state))) return { error: '这条待办已经有任务在办，用 work_read 看进度' }
  const sent = await ledger.dispatch(title, brief, undefined, false, undefined, 'patrol', undefined, undefined, context, todoId)
  const current = ledger.p.store.get('assistant-todos', todoId) as Todo | undefined
  if (current && 'id' in sent) ledger.p.store.put('assistant-todos', todoId, { ...current, workId: sent.id })
  return sent
}
