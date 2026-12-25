// 控制台助理相关单测：API、模型、通知、面板。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  fetchAssistantPanel,
  fetchAssistantView,
  isAssistantUnavailable,
  sendAssistantTurn,
  stopAssistantTurn,
  stopAssistantWork,
  submitAssistantAnswer,
  uploadAssistantFile,
} from '../apps/web/src/features/assistant/assistant-api.js'
import {
  actionCounterLabel,
  assistantDetail,
  assistantHref,
  assistantPanelKey,
  assistantParentHref,
  assistantSummaryCounts,
  DEFAULT_ASSISTANT_PANEL,
  describeTurn,
  isRecommendedOption,
  lastAssistantPanel,
  mergeTurns,
  normalizeActionQuestions,
  normalizeAssistantView,
  orderedTimeline,
  POLL_BUSY_MS,
  POLL_IDLE_MS,
  POLL_LIVE_MS,
  panelLoading,
  parseAssistantPanelPrefs,
  pendingBoardEntries,
  pendingEntryHref,
  pollIntervalMs,
  questionStepLabel,
  recordQuestionAnswer,
  resolveAssistantPanel,
  workDetailHref,
  workExecutor,
  workMeta,
  workSpan,
  workSteps,
  workTaskHref,
} from '../apps/web/src/features/assistant/assistant-model.js'
import {
  DEFAULT_PREFS,
  hasAnyNotifyChannel,
  NOTIFY_STORAGE_KEY,
  noticeBody,
  notifyCandidates,
  notifyEvents,
  readPrefs,
} from '../apps/web/src/features/assistant/assistant-notify-model.js'
import {
  brainStateLabel,
  channelStateLabel,
  formatDueStatus,
  groupTools,
  nextPatrolText,
  normalizeInboxPanel,
  normalizeNotesPanel,
  normalizePatrolPanel,
  normalizeSettingsPanel,
  normalizeTodosPanel,
  noteStatusMeta,
  PANEL_PAGE_SIZE,
  PANEL_POLL_MS,
  patrolTriggerLabel,
  recallBudgetLabel,
  sortActiveNotes,
  sortClosedTodos,
  sortEndedNotes,
  sortInboxItems,
  sortOpenTodos,
  todoStatusMeta,
  toolLabel,
} from '../apps/web/src/features/assistant/assistant-panels-model.js'
import { plainText } from '../apps/web/src/lib/plain-text.js'
import { RequestError } from '../apps/web/src/lib/request.js'
import { hasCode, webSource } from './helpers/web-source.mjs'

// ===== assistant-api =====
{
  // provenance: synthetic fetch stubs; no network.

  test('assistant-api：请求带 x-agent-mesh-console: assistant 与四条方法体', async () => {
    const seen = []
    const stub = async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }

    await fetchAssistantView({ before: 't-5', page: 2 }, stub)
    await fetchAssistantPanel('inbox', { page: 2 }, stub)
    await fetchAssistantPanel('inbox', { id: 'n-1' }, stub)
    await fetchAssistantPanel('settings', undefined, stub)
    await sendAssistantTurn('你好', [], stub)
    await submitAssistantAnswer('act-1', { q1: { approve: true } }, stub)
    await stopAssistantWork('w-1', stub)
    await sendAssistantTurn('', ['f-1'], stub)
    await stopAssistantTurn('t-1', stub)

    assert.equal(seen.length, 9)
    for (const call of seen) {
      assert.equal(call.url, '/api/assistant')
      assert.equal(call.headers['content-type'], 'application/json')
      assert.equal(call.headers['x-agent-mesh-console'], 'assistant')
    }
    assert.deepEqual(seen[0].body, { method: 'assistant.view', args: { before: 't-5', page: 2 } })
    assert.deepEqual(seen[1].body, { method: 'assistant.view', args: { panel: 'inbox', page: 2 } })
    assert.deepEqual(seen[2].body, { method: 'assistant.view', args: { panel: 'inbox', id: 'n-1' } })
    assert.deepEqual(seen[3].body, { method: 'assistant.view', args: { panel: 'settings' } })
    assert.deepEqual(seen[4].body, { method: 'assistant.turn', args: { text: '你好' } })
    assert.deepEqual(seen[5].body, { method: 'assistant.answer', args: { actionId: 'act-1', answers: { q1: { approve: true } } } })
    assert.deepEqual(seen[6].body, { method: 'assistant.work.stop', args: { workId: 'w-1' } })
    assert.deepEqual(seen[7].body, { method: 'assistant.turn', args: { text: '', attachments: ['f-1'] } })
    assert.deepEqual(seen[8].body, { method: 'assistant.turn.stop', args: { turnId: 't-1' } })
  })

  test('附件上传：按块顺序发送，首块带文件名与大小，中止后不再发送', async () => {
    const bytes = Buffer.from('0123456789')
    const file = new File([bytes], '说明.txt')
    const calls = []
    const progress = []
    const stub = async (_url, init) => {
      const { args } = JSON.parse(init.body)
      calls.push(args)
      const received = args.offset + Buffer.from(args.data, 'base64').length
      const body = received === 10 ? { id: 'u1', received, name: '说明.txt', size: 10, image: false } : { id: 'u1', received }
      return { ok: true, status: 200, json: async () => body }
    }
    const done = await uploadAssistantFile(file, { chunkSize: 4, onProgress: (p) => progress.push(p), fetchImpl: stub })
    assert.equal(done.name, '说明.txt')
    assert.deepEqual(
      calls.map(({ uploadId, name, size, offset }) => ({ uploadId, name, size, offset })),
      [
        { uploadId: undefined, name: '说明.txt', size: 10, offset: 0 },
        { uploadId: 'u1', name: undefined, size: undefined, offset: 4 },
        { uploadId: 'u1', name: undefined, size: undefined, offset: 8 },
      ],
    )
    assert.equal(Buffer.concat(calls.map((c) => Buffer.from(c.data, 'base64'))).toString(), '0123456789')
    assert.deepEqual(progress, [0.4, 0.8, 1])

    calls.length = 0
    const controller = new AbortController()
    await assert.rejects(uploadAssistantFile(file, { chunkSize: 4, signal: controller.signal, onProgress: () => controller.abort(), fetchImpl: stub }))
    assert.equal(calls.length, 1)
  })

  test('isAssistantUnavailable：404 或 -32004 判不可用，其他错误当作暂态', () => {
    assert.equal(isAssistantUnavailable(new RequestError('Not found', { status: 404 })), true)
    assert.equal(isAssistantUnavailable(new RequestError('Disabled', { status: 400, code: -32004 })), true)
    assert.equal(isAssistantUnavailable(new RequestError('Offline', { status: 503 })), false)
  })

  test('请求失败的提示：断网和没有正常返回给出中文说明，服务端的错误原样抛出', async () => {
    const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => JSON.parse(body) })
    const failure = (fetchImpl) =>
      fetchAssistantView({}, fetchImpl).then(
        () => assert.fail('应当失败'),
        ({ message, status, code }) => ({ message, status, code }),
      )
    assert.deepEqual(await failure(async () => Promise.reject(new TypeError('Failed to fetch'))), {
      message: '连不上控制台，请检查网络后重试',
      status: 0,
      code: undefined,
    })
    assert.deepEqual(await failure(reply(502, '<html>')), { message: '控制台没有正常返回（HTTP 502）', status: 502, code: undefined })
    assert.deepEqual(await failure(reply(400, '{"error":"正在处理上一条","code":-32004}')), { message: '正在处理上一条', status: 400, code: -32004 })
  })
}

// ===== assistant-model =====
{
  // provenance: synthetic — mock data conforming to assistant command contracts.

  const NOW = new Date(2026, 11, 18, 15, 30, 0).getTime()

  test('pollIntervalMs：自己的话在处理 0.8 秒，只有后台轮次 2 秒，空闲 10 秒', () => {
    assert.deepEqual([POLL_LIVE_MS, POLL_BUSY_MS, POLL_IDLE_MS], [800, 2000, 10000])
    assert.equal(pollIntervalMs({ conversation: { busy: true, active: [{ id: 't1' }] } }), 800)
    assert.equal(pollIntervalMs({ conversation: { busy: true, active: [] } }), 2000)
    assert.equal(pollIntervalMs({ conversation: { busy: false } }, true), 800)
    assert.equal(pollIntervalMs({ conversation: { busy: false } }, false), 10000)
    assert.equal(pollIntervalMs(null, false), 10000)
  })

  test('describeTurn：用户轮、非用户折叠卡与静默轮', () => {
    const user = describeTurn({ id: 't1', at: NOW, origin: 'user', input: '帮我查磁盘', reply: '已经安排去查了。', quiet: false })
    assert.equal(user.origin, 'user')
    assert.equal(user.userText, '帮我查磁盘')
    assert.equal(user.replyText, '已经安排去查了。')
    assert.equal(user.card, null)

    const backflow = describeTurn({
      id: 't2',
      at: NOW,
      origin: 'backflow',
      reply: 'laptop 剩余 120 GB。',
      quiet: false,
      card: { title: '任务进展', items: [{ workId: 'w1', title: '查 laptop 磁盘', text: '剩余 120 GB' }] },
    })
    assert.equal(backflow.origin, 'backflow')
    assert.equal(backflow.card.title, '任务进展')
    assert.equal(backflow.card.items.length, 1)
    assert.equal(backflow.replyText, 'laptop 剩余 120 GB。')

    const quiet = describeTurn({
      id: 't3',
      at: NOW,
      origin: 'system',
      reply: '不应显示',
      quiet: true,
      reason: '例行收件，没有变化。',
      card: { title: '自动巡检', items: [{ title: '例行检查', text: '无异常' }] },
    })
    assert.equal(quiet.quiet, true)
    assert.equal(quiet.card.title, '自动巡检')
    assert.equal(quiet.card.reason, '例行收件，没有变化。')
    assert.equal(backflow.card.reason, '')
    assert.equal(quiet.replyText, '')
  })

  test('describeTurn：后台轮次没有条目时也不露出内部提示词', () => {
    const turn = describeTurn({
      id: 't4',
      at: NOW,
      origin: 'patrol',
      input: '你是巡查助手，请检查以下条目',
      reply: '',
      quiet: true,
      card: { title: '巡查', items: [] },
    })
    assert.deepEqual(turn.card, { title: '巡查', items: [], reason: '' })
    assert.doesNotMatch(JSON.stringify(turn), /巡查助手/)
  })

  test('等待复查的任务显示复查时间，详情地址带任务编号', () => {
    const at = new Date(NOW)
    const recheckAt = new Date(at.getFullYear(), at.getMonth(), at.getDate(), 23, 5).getTime()
    const view = normalizeAssistantView({
      board: { running: [{ id: 'w1', title: '等构建', state: 'rechecking', recheck: { at: recheckAt, text: '看构建结果', secret: 1 } }] },
    })
    const [work] = view.board.running
    assert.deepEqual(work.recheck, { at: recheckAt, text: '看构建结果' })
    assert.deepEqual(workMeta(work, NOW), { label: '23:05 复查', tone: 'na' })
    assert.deepEqual(workMeta({ state: 'rechecking' }, NOW), { label: '等待复查', tone: 'na' })
    assert.equal(workDetailHref(work), '#/assistant/tasks/w1')
    assert.equal(workDetailHref(null), '#/assistant/tasks')
  })

  test('任务进展：结束的一步只写状态，答复和续派拆成标题与正文，提议的问题不重复任务内容', () => {
    const at = new Date(2026, 11, 23, 9, 0).getTime()
    const brief = '检查 **三台** 的磁盘\n1. 先看 cloud'
    const raw = `先说过程\n结论：都正常，\`mac\` 剩 40%`
    const work = {
      id: 'w1',
      state: 'done',
      brief,
      conclusion: raw,
      executor: 'cloud-primary/coder',
      createdAt: at,
      updatedAt: at + 3 * 60000,
      timeline: [
        { at, text: `用户答复：${brief} → 去办` },
        { at, text: '已派发' },
        { at, text: '等待用户答复' },
        { at, text: '用户答复：选哪台？\nmac 还是 laptop → laptop' },
        { at, text: '续派：再看一眼\n`laptop`' },
        { at, text: '12-23 22:15 复查：看 `df -h`' },
        { at: at + 3 * 60000, text: '都正常，`mac` 剩 40%' },
      ],
    }
    const steps = workSteps(work, at + 3600000)
    assert.deepEqual(
      steps.map(({ text, body }) => (body === undefined ? [text] : [text, body])),
      [
        ['已完成'],
        ['12-23 22:15 复查', '看 `df -h`'],
        ['续派', '再看一眼\n`laptop`'],
        ['你的答复：laptop', '选哪台？\nmac 还是 laptop'],
        ['等你决定'],
        ['已派发'],
        ['你的答复：去办'],
      ],
    )
    assert.deepEqual([steps[0].tone, steps[1].tone, steps[0].time], ['ok', 'na', '09:03'])
    assert.equal(new Set(steps.map((step) => step.key)).size, steps.length)
    // 没结束时最后一步照原文显示，结论与最后一步不同时也是
    assert.equal(workSteps({ ...work, state: 'running' })[0].text, '都正常，mac 剩 40%')
    assert.equal(workSteps({ state: 'canceled', conclusion: '原因', timeline: [{ at, text: '已放弃' }] })[0].text, '已放弃')
    assert.deepEqual(workSteps(null), [])

    assert.equal(workSpan(work, at + 3600000), '09:00 派出 · 用时 3 分')
    assert.equal(workSpan({ ...work, state: 'running' }, at + 3600000), '09:00 派出 · 用时 1 时')
    assert.deepEqual(workExecutor(work), { node: 'cloud-primary', agent: 'coder' })
    for (const executor of [undefined, '', 'cloud-primary']) assert.equal(workExecutor({ executor }), null)
  })

  test('决策卡多题逐题推进、推荐项判定与计数文案', () => {
    const action = {
      id: 'act-1',
      kind: 'question',
      title: '部署确认',
      questions: [
        {
          id: 'q1',
          kind: 'single',
          prompt: '选哪个节点？',
          options: [
            { id: 'a', label: 'cloud' },
            { id: 'b', label: 'laptop' },
          ],
          recommended: 'a',
        },
        {
          id: 'q2',
          kind: 'multi',
          prompt: '同步哪些项？',
          options: [
            { id: 's', label: '技能' },
            { id: 'm', label: 'MCP' },
          ],
        },
        { id: 'q3', kind: 'approval', prompt: '确认立即重启？' },
      ],
      createdAt: NOW,
    }
    const qs = normalizeActionQuestions(action)
    assert.equal(qs.length, 3)
    assert.equal(isRecommendedOption(qs[0], qs[0].options[0]), true)
    assert.equal(isRecommendedOption(qs[0], qs[0].options[1]), false)
    assert.equal(actionCounterLabel(1), '')
    assert.equal(actionCounterLabel(3), '1/3')
    assert.equal(questionStepLabel(0, 1), '')
    assert.equal(questionStepLabel(1, 3), '第 2/3 题')

    const s1 = recordQuestionAnswer(qs, 0, {}, 'a')
    assert.equal(s1.done, false)
    assert.equal(s1.nextStep, 1)
    assert.deepEqual(s1.answers, { q1: 'a' })

    const s2 = recordQuestionAnswer(qs, s1.nextStep, s1.answers, ['s', 'm'])
    assert.equal(s2.done, false)
    assert.equal(s2.nextStep, 2)

    const s3 = recordQuestionAnswer(qs, s2.nextStep, s2.answers, { approve: false, reason: '稍后再说' })
    assert.equal(s3.done, true)
    assert.deepEqual(s3.answers, { q1: 'a', q2: ['s', 'm'], q3: { approve: false, reason: '稍后再说' } })
  })

  test('normalizeAssistantView、pendingBoardEntries、assistantSummaryCounts 与 mergeTurns', () => {
    const view = normalizeAssistantView({
      conversation: {
        busy: false,
        turns: [
          { id: 't2', at: 200 },
          { id: 't3', at: 300 },
        ],
        nextBefore: 't2',
      },
      board: {
        pending: [
          {
            id: 'w1',
            title: '删除旧日志',
            state: 'waiting',
            taskId: 'task-1',
            timeline: [
              { at: 100, text: '已派发' },
              { at: 200, text: '等待审批' },
            ],
          },
        ],
        running: [{ id: 'w2', title: '排查报错', state: 'running', taskId: 'task-2' }],
        done: { items: [{ id: 'w3', title: '查磁盘', state: 'done', conclusion: '剩 120 GB' }], page: 1, pages: 2 },
      },
      actions: [
        { id: 'a2', workId: null, kind: 'proposal', title: '要不要重跑巡检', questions: [{ id: 'p1', kind: 'approval', prompt: '去办？' }], createdAt: 2000 },
        { id: 'a1', workId: 'w1', kind: 'approval', title: '删除旧日志', questions: [{ id: 'ap1', kind: 'approval', prompt: '确认删除？' }], createdAt: 1000 },
      ],
    })

    // actions 按创建时间最早的在前
    assert.deepEqual(
      view.actions.map((a) => a.id),
      ['a1', 'a2'],
    )

    // pendingBoardEntries：w1 与 a1 合并成一条，独立提议 a2 单独一条
    const entries = pendingBoardEntries(view)
    assert.equal(entries.length, 2)
    assert.equal(entries[0].work.id, 'w1')
    assert.equal(entries[0].action.id, 'a1')
    assert.equal(entries[1].work, null)
    assert.equal(entries[1].action.id, 'a2')

    assert.deepEqual(assistantSummaryCounts(view), { deciding: 2, running: 1, hasAny: true })
    assert.equal(workTaskHref(view.board.pending[0]), '#/tasks/task-1')
    assert.equal(workTaskHref({}), '')
    assert.deepEqual(
      orderedTimeline(view.board.pending[0].timeline).map((t) => t.text),
      ['等待审批', '已派发'],
    )

    // mergeTurns：更早轮次前置且按 id 去重
    assert.deepEqual(
      mergeTurns([{ id: 't1' }, { id: 't2', stale: true }], view.conversation.turns).map((t) => t.id),
      ['t1', 't2', 't3'],
    )
  })

  test('路由键、页面标题与源码结构检查', () => {
    // 占位的标题和版式与到达后的页面一致
    assert.deepEqual(panelLoading('settings', ['tools']), { title: '助理工具', shape: 'list' })
    assert.deepEqual(panelLoading('settings', ['persona', 'rules']), { title: '对话规则', shape: 'text' })
    assert.deepEqual(panelLoading('schedules', ['patrol']), { title: '定时巡查', shape: 'props' })
    assert.deepEqual(panelLoading('tasks'), { title: '派发任务', shape: 'list' })
    assert.equal(assistantPanelKey({ page: 'assistant', parts: ['inbox'] }), 'inbox')
    assert.equal(assistantPanelKey({ page: 'assistant', parts: [] }), null)
    assert.equal(assistantPanelKey({ page: 'assistant', parts: ['nope'] }), null)
    assert.equal(assistantPanelKey({ page: 'tasks', parts: ['inbox'] }), null)
    // 面板后面的部分是条目：编号按需解码，坏编码与列表页都是空数组；详情的上一级是所在面板
    assert.deepEqual(assistantDetail({ page: 'assistant', parts: ['todos', 'a%2Fb', 'edit'] }), ['a/b', 'edit'])
    assert.deepEqual(assistantDetail({ page: 'assistant', parts: ['todos', ''] }), [])
    assert.deepEqual(assistantDetail({ page: 'assistant', parts: ['todos', '%E0%A4%A'] }), [])
    assert.deepEqual(assistantDetail({ page: 'tasks', parts: ['x'] }), [])
    assert.equal(assistantHref('todos', 'a/b'), '#/assistant/todos/a%2Fb')
    assert.equal(assistantParentHref('tasks', ['w1']), '#/assistant/tasks')
    assert.equal(assistantParentHref('settings', ['channel', 'wechat']), '#/assistant/settings')
    assert.equal(assistantParentHref('settings', ['persona', 'rules']), '#/assistant/settings/persona')

    // 面板开关：路由优先；否则关掉时不显示，开着时用上次看的面板，缺省为总览
    assert.equal(resolveAssistantPanel('todos', { open: false, key: 'inbox' }), 'todos')
    assert.equal(resolveAssistantPanel(null, { open: false, key: 'inbox' }), null)
    assert.equal(resolveAssistantPanel(null, { open: true, key: 'inbox' }), 'inbox')
    assert.equal(resolveAssistantPanel(null, undefined), DEFAULT_ASSISTANT_PANEL)
    assert.equal(DEFAULT_ASSISTANT_PANEL, 'overview')
    assert.equal(lastAssistantPanel({ open: false, key: 'notes' }), 'notes')
    assert.equal(lastAssistantPanel({ key: 'gone' }), 'overview')
    assert.deepEqual(parseAssistantPanelPrefs(null), { open: true, key: 'overview' })
    assert.deepEqual(parseAssistantPanelPrefs('{"open":false,"key":"notes"}'), { open: false, key: 'notes' })
    assert.deepEqual(parseAssistantPanelPrefs('{"key":"gone"}'), { open: true, key: 'overview' })
    assert.deepEqual(parseAssistantPanelPrefs('not json'), { open: true, key: 'overview' })

    // 打开控制台默认进助理；助理页由对话加右侧面板组成，面板可关闭，每个菜单项都有视图
    const appSrc = webSource('app/App.jsx')
    assert.ok(hasCode(appSrc, "page: parts[0] || 'assistant'"))
    const wsSrc = webSource('features/assistant/AssistantWorkspace.jsx')
    assert.match(wsSrc, /<Assistant\s/)
    assert.match(wsSrc, /关闭面板/)
    assert.match(wsSrc, /Popover.Trigger/)
    assert.match(wsSrc, /Popover.Close/)

    const chatSrc = webSource('features/assistant/Assistant.jsx')
    assert.match(chatSrc, /session\/Message\.jsx/)
    assert.match(chatSrc, /AssistantActionCard/)
    assert.match(chatSrc, /AssistantTurnCard/)
    assert.match(chatSrc, /AssistantTaskStrip/)

    const tasksSrc = webSource('features/assistant/AssistantTasks.jsx')
    assert.match(tasksSrc, /AssistantActionCard/)
    assert.match(tasksSrc, /Pager/)
    assert.match(tasksSrc, /执行过程/)
  })

  test('定时任务覆盖全部类型，保留停用项，不靠名称猜测', async () => {
    const { assistantJobs } = await import('../apps/web/src/features/assistant/automation-model.js')
    const jobs = [{ id: 'assistant-other', kind: 'agent' }, { id: 'daily', kind: 'assistant', enabled: false }, { id: 'work' }]
    assert.deepEqual(
      assistantJobs([{ ok: true, result: { enabled: true, jobs } }]).map((j) => j.id),
      jobs.map((j) => j.id),
    )
    assert.deepEqual(assistantJobs([]), [])
  })

  test('助理面板以 1200px 为界，宽屏固定 480px；768–1199px 右侧抽屉；<768px 全屏', async () => {
    const M = await import('../apps/web/src/features/assistant/assistant-model.js')
    // 断点、偏好键与深链解析
    assert.equal(M.ASSISTANT_FULLSCREEN_QUERY, '(width < 1200px)')
    assert.equal(M.ASSISTANT_PANEL_PREFS_KEY, 'agent-mesh:assistant-panel')
    assert.equal(M.resolveAssistantPanel(null, M.parseAssistantPanelPrefs('{"key":"inbox"}')), 'inbox')
    assert.equal(M.resolveAssistantPanel(null, M.parseAssistantPanelPrefs('{"open":false,"key":"inbox"}')), null)
    assert.equal(M.resolveAssistantPanel('todos', M.parseAssistantPanelPrefs('{"open":false}')), 'todos')
    assert.equal(M.resolveAssistantPanel('nope', M.parseAssistantPanelPrefs(null)), 'overview')
    // 抽屉与窄屏断点
    assert.equal(M.ASSISTANT_DRAWER_QUERY, '(min-width: 768px) and (width < 1200px)')
    assert.equal(M.ASSISTANT_NARROW_QUERY, '(width < 768px)')
    const source = webSource('features/assistant/AssistantWorkspace.jsx')
    assert.match(webSource('tokens.css'), /--assistant-w: 480px;/)
    assert.match(source, /w-\(--assistant-w\) shrink-0/)
    assert.match(source, /Dialog\.Content\s+className=\{`fixed inset-0/)
    // 768–1199px：右侧抽屉盖在对话上，带遮罩，点遮罩或 Esc 关闭
    assert.match(source, /data-assistant-drawer="true"/)
    assert.match(source, /assistant-drawer absolute inset-y-0 right-0/)
    assert.match(source, /w-\(--assistant-w\) max-w-full/)
    // 顶栏：左侧「当前面板名 ▾」打开菜单，右侧筛选与关闭按钮
    assert.match(source, /Popover\.Trigger/)
    assert.match(source, /Popover\.Close/)
    assert.match(source, /aria-label="切换助理面板"/)
    assert.match(source, /关闭面板/)
    assert.ok(hasCode(source, '<MobileBack label="返回对话"'))
    // 详情时顶栏换成「‹ 返回」
    assert.ok(hasCode(source, '<MobileBack label="返回" onClick={back}'))
    // 面板打开期间按 30 秒刷新收件箱第 1 页，供角标与概览使用
    assert.ok(hasCode(source, "useAssistantPanel('inbox', { normalize: normalizeInboxPanel, active: panelOpen })"))
  })

  test('总览按定时任务去重，最近失败排在前面，排除旧记录', async () => {
    const { recentFailures } = await import('../apps/web/src/features/assistant/automation-model.js')
    const now = Date.now()
    const jobs = [1, 2, 3].map((id) => ({
      id,
      recentRuns: [1, 2].map((n) => ({ status: 'failed', slot: new Date(now - (id === 1 ? 90000000 : 5000 - id) * n).toISOString() })),
    }))
    assert.deepEqual(
      recentFailures(jobs, now).map((j) => j.id),
      [3, 2],
    )
  })
}

// ===== 助理页：面板外壳、角标与概览的数据层 =====
// provenance: synthetic — mock data conforming to assistant.view / console.query contracts.
{
  const M = await import('../apps/web/src/features/assistant/assistant-model.js')
  const P = await import('../apps/web/src/features/assistant/assistant-panels-model.js')
  const DAY = new Date(2026, 11, 20, 10, 0, 0).getTime()
  const AFTER_MIDNIGHT = new Date(2026, 11, 20, 0, 10, 0).getTime()
  const iso = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).toISOString()

  const inbox = (items) => P.normalizeInboxPanel({ items, page: 1, pages: 1 })
  const settings = (raw = {}) => P.normalizeSettingsPanel(raw)
  const view = (board = {}, actions = []) =>
    M.normalizeAssistantView({
      conversation: { busy: false, turns: [] },
      board: { pending: [], running: [], done: { items: [], page: 1, pages: 1 }, ...board },
      actions,
    })

  test('收件箱角标：未过目条数，空数据与全部已过目都是 0', () => {
    assert.equal(M.unreadInboxCount(inbox([])), 0)
    assert.equal(M.unreadInboxCount(null), 0)
    assert.equal(M.unreadInboxCount({ items: 'bad' }), 0)
    assert.equal(
      M.unreadInboxCount(
        inbox([
          { id: 'a', seen: true },
          { id: 'b', seen: true },
        ]),
      ),
      0,
    )
    const panel = inbox([
      { id: 'a', seen: true },
      { id: 'b', seen: false },
      { id: 'c', seen: false },
    ])
    assert.equal(M.unreadInboxCount(panel), 2)
    assert.deepEqual(
      M.unreadInboxItems(panel).map((item) => item.id),
      ['b', 'c'],
    )
    assert.deepEqual(
      M.unreadInboxItems(panel, 1).map((item) => item.id),
      ['b'],
    )
  })

  test('进行中待办：已过期的最前，再是今天到期或今天提醒的，其余按到期时间，没写到期的按提醒时间', () => {
    const todos = [
      { id: 'undated', createdAt: iso(2026, 11, 1, 9, 0) },
      { id: 'due-later', dueAt: iso(2026, 11, 25, 9, 0), remindAt: iso(2026, 11, 24, 9, 0) },
      { id: 'remind-tomorrow', remindAt: iso(2026, 11, 21, 9, 0) },
      { id: 'due-today', dueAt: iso(2026, 11, 20, 18, 0), remindAt: iso(2026, 11, 21, 9, 0) },
      { id: 'remind-today', remindAt: iso(2026, 11, 20, 14, 0) },
      { id: 'late', dueAt: iso(2026, 11, 20, 9, 0), remindAt: iso(2026, 11, 22, 9, 0) },
      { id: 'reminded-today', dueAt: iso(2026, 11, 26, 9, 0), remindAt: iso(2026, 11, 21, 9, 0), lastRemindedAt: iso(2026, 11, 20, 9, 0) },
      { id: 'reminded-yesterday', dueAt: iso(2026, 11, 27, 9, 0), remindAt: iso(2026, 11, 21, 9, 0), lastRemindedAt: iso(2026, 11, 19, 9, 0) },
      null,
    ]
    const sorted = P.sortOpenTodos(todos, DAY)
    assert.deepEqual(
      sorted.map((t) => [t.id, P.todoUrgency(t, DAY)?.label]),
      [
        ['late', '已过期'],
        ['remind-today', '今天'],
        ['due-today', '今天'],
        ['reminded-today', '今天'],
        ['remind-tomorrow', undefined],
        ['due-later', undefined],
        ['reminded-yesterday', undefined],
        ['undated', undefined],
      ],
    )
    assert.deepEqual(P.sortOpenTodos(null), [])
  })

  test('近 24 小时失败的台账任务：跨午夜按时间差计，已完成的旧任务不算', () => {
    const failed = (id, at) => ({ id, title: `任务 ${id}`, state: 'failed', updatedAt: at })
    const v = view({
      done: {
        items: [
          failed('recent', iso(2026, 11, 20, 9, 30)),
          failed('yesterday', iso(2026, 11, 19, 23, 50)),
          failed('old', iso(2026, 11, 18, 23, 0)),
          { id: 'done', title: '正常完成', state: 'done', updatedAt: iso(2026, 11, 20, 9, 0) },
        ],
        page: 1,
        pages: 1,
      },
    })
    assert.deepEqual(
      M.recentFailedWorks(v.board.done.items, DAY).map((w) => w.id),
      ['recent', 'yesterday'],
    )
    // 跨午夜：00:10 时昨晚 23:50 仍在 24 小时内，前天 23:00 不在
    assert.deepEqual(
      M.recentFailedWorks(v.board.done.items, AFTER_MIDNIGHT).map((w) => w.id),
      ['recent', 'yesterday'],
    )
    assert.deepEqual(M.recentFailedWorks(null, DAY), [])
  })

  test('近 24 小时失败的全部取回：翻页到更早的为止，翻页间隙挪位的不重复', async () => {
    const base = new Date(DAY).getTime()
    const failed = (n, minutes) => ({ id: `w${n}`, state: 'failed', updatedAt: new Date(base - minutes * 60000).toISOString() })
    const recent = Array.from({ length: 23 }, (_, i) => failed(i + 1, i))
    const older = Array.from({ length: 27 }, (_, i) => failed(i + 24, 2000 + i))
    const fetcher = (list) => {
      const asked = []
      const get = async (page) => {
        asked.push(page)
        return { items: list.slice((page - 1) * 10, page * 10), page, pages: Math.ceil(list.length / 10) }
      }
      return { asked, get }
    }
    const many = fetcher([...recent, ...older])
    const found = await M.allRecentFailures(many.get, DAY)
    assert.equal(M.recentFailedWorks(found.items, DAY).length, 23)
    assert.deepEqual(many.asked, [1, 2, 3])
    const [tasks] = M.overviewSections({ failedWorks: found.items, now: DAY }).sections
    assert.deepEqual([tasks.key, tasks.count, tasks.items.length, tasks.more], ['tasks', 23, 23, false])

    const few = fetcher(recent.slice(0, 4))
    assert.equal((await M.allRecentFailures(few.get, DAY)).items.length, 4)
    assert.deepEqual(few.asked, [1])

    const shifted = async (page) => ({ items: page === 1 ? recent.slice(0, 10) : recent.slice(9, 15), page, pages: 2 })
    assert.equal((await M.allRecentFailures(shifted, DAY)).items.length, 15)
  })

  test('概览区块：空数据与只有已结束任务时为空态，不显示任何框', () => {
    const empty = M.overviewSections({})
    assert.deepEqual(empty, { sections: [], quiet: true })
    const onlyDone = M.overviewSections({
      view: view({
        done: { items: [{ id: 'w1', title: '查磁盘', state: 'done', conclusion: '剩 120 GB', updatedAt: iso(2026, 11, 20, 8, 0) }], page: 1, pages: 1 },
      }),
      todos: P.normalizeTodosPanel(null),
      inbox: inbox([]),
      jobs: [],
      settings: null,
      now: DAY,
    })
    assert.equal(onlyDone.quiet, true)
    assert.deepEqual(onlyDone.sections, [])
  })

  test('总览区块：等你决定、任务列表、待办事项、未读消息按顺序出现，进行中的最多 3 条，待办只列过期的和今天的', () => {
    const v = view(
      {
        pending: [{ id: 'w1', title: '删除旧日志', state: 'waiting', createdAt: iso(2026, 11, 20, 9, 0), brief: '清掉 30 天前的日志' }],
        running: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `r${n}`, title: `运行 ${n}`, state: 'running', createdAt: iso(2026, 11, 20, 9, n) })),
      },
      [{ id: 'a2', workId: null, kind: 'proposal', title: '要不要重跑巡检', createdAt: iso(2026, 11, 20, 9, 30) }],
    )
    const result = M.overviewSections({
      view: v,
      todos: P.normalizeTodosPanel({
        open: [
          { id: 't1', title: '写周报', remindAt: iso(2026, 11, 20, 14, 0) },
          { id: 't2', title: '订会议室', dueAt: iso(2026, 11, 21, 10, 0), remindAt: iso(2026, 11, 20, 15, 0) },
          { id: 't3', title: '下周体检', dueAt: iso(2026, 11, 28, 10, 0), remindAt: iso(2026, 11, 27, 9, 0) },
          { id: 't4', title: '没有时间的待办' },
          { id: 't5', title: '续期域名', dueAt: iso(2026, 11, 26, 10, 0), remindAt: iso(2026, 11, 25, 9, 0) },
          { id: 't6', title: '交水电费', dueAt: iso(2026, 11, 19, 10, 0), remindAt: iso(2026, 11, 22, 9, 0) },
          { id: 't7', title: '查备份', remindAt: iso(2026, 11, 22, 9, 0) },
        ],
      }),
      inbox: inbox([
        { id: 'n1', title: '未读一', seen: false },
        { id: 'n2', title: '已读', seen: true },
        { id: 'n3', title: '未读二', seen: false },
      ]),
      jobs: [],
      settings: settings({ brain: { state: 'ready', model: 'gemini' } }),
      now: DAY,
    })
    assert.equal(result.quiet, false)
    assert.deepEqual(
      result.sections.map((s) => s.key),
      ['deciding', 'tasks', 'todos', 'inbox'],
    )
    const by = Object.fromEntries(result.sections.map((s) => [s.key, s]))
    assert.equal(by.deciding.count, 2)
    assert.equal(by.deciding.entries[0].work.id, 'w1')
    assert.equal(by.deciding.entries[1].action.id, 'a2')
    assert.equal(by.tasks.count, 7)
    assert.deepEqual(
      by.tasks.items.map((t) => t.work.id),
      ['r1', 'r2', 'r3'],
    )
    assert.equal(by.inbox.count, 2)
    assert.deepEqual(
      by.inbox.items.map((n) => n.id),
      ['n1', 'n3'],
    )
    // 以后的和没写日期的不列，数量是列出来的条数，另有「全部」
    assert.deepEqual(
      by.todos.items.map((t) => t.id),
      ['t6', 't1', 't2'],
    )
    assert.equal(by.todos.count, 3)
    assert.deepEqual([by.tasks.more, by.todos.more, by.inbox.more], [true, true, false])
  })

  test('总览：失败的任务和今天的待办全列，未读最多 3 条；只剩以后的待办时没有要关心的事', () => {
    const { sections, quiet } = M.overviewSections({
      todos: P.normalizeTodosPanel({
        open: [1, 2, 3, 4, 5].map((n) => ({ id: `t${n}`, title: `待办 ${n}`, remindAt: iso(2026, 11, 20, 10 + n, 0) })),
        closed: { items: [{ id: 'closed', title: '办完了', status: 'done' }] },
      }),
      inbox: inbox([1, 2, 3, 4].map((n) => ({ id: `n${n}`, title: `未读 ${n}`, seen: false }))),
      jobs: [1, 2, 3, 4].map((n) => ({ id: `job-${n}`, title: `任务 ${n}`, recentRuns: [{ status: 'failed', slot: iso(2026, 11, 20, 8, n) }] })),
      now: DAY,
    })
    assert.deepEqual(
      sections.map((s) => [s.key, s.count, s.items.length, s.more]),
      [
        ['tasks', 4, 4, false],
        ['todos', 5, 5, false],
        ['inbox', 4, 3, true],
      ],
    )
    assert.equal(quiet, false)
    const later = P.normalizeTodosPanel({
      open: [
        { id: 'later', title: '下周体检', dueAt: iso(2026, 11, 28, 10, 0) },
        { id: 'undated', title: '没有日期' },
      ],
    })
    assert.deepEqual(M.overviewSections({ todos: later, now: DAY }), { sections: [], quiet: true })
  })

  test('面板菜单的数量：算全部有效的，有要用户处理的按状态带颜色，是 0 的不写', () => {
    const running = [
      { id: 'r1', title: '在跑', state: 'running' },
      { id: 'r2', title: '等复查', state: 'rechecking' },
    ]
    const deciding = view({ pending: [{ id: 'w1', title: '选日期', state: 'waiting' }], running }, [{ id: 'a1', workId: 'w1', kind: 'input', title: '选哪天' }])
    const later = { id: 'later', title: '下周体检', dueAt: iso(2026, 11, 28, 10, 0) }
    const today = { id: 'today', title: '写周报', remindAt: iso(2026, 11, 20, 14, 0) }
    const late = { id: 'late', title: '交水电费', dueAt: iso(2026, 11, 19, 10, 0) }
    const todos = (...open) => P.normalizeTodosPanel({ open, closed: { items: [{ id: 'closed' }] } })
    assert.deepEqual(
      M.panelCounts({
        view: deciding,
        todos: todos(later, today, late),
        notes: P.normalizeNotesPanel({ active: [{ id: 'n1' }, { id: 'past', expiresAt: iso(2026, 11, 20, 9, 0) }] }),
        inbox: inbox([
          { id: 'u', seen: false },
          { id: 's', seen: true },
        ]),
        now: DAY,
      }),
      {
        tasks: { count: 3, tone: 'warn', note: '有等你决定的' },
        inbox: { count: 1, tone: 'run', note: '未读' },
        todos: { count: 3, tone: 'bad', note: '有已过期的' },
        notes: { count: 1 },
      },
    )
    const calm = M.panelCounts({ view: view({ running }), todos: todos(later), now: DAY })
    assert.deepEqual(calm, { tasks: { count: 2 }, todos: { count: 1 } })
    assert.deepEqual(M.panelCounts({ view: null, todos: todos(later, today), now: DAY }), { todos: { count: 2, tone: 'warn', note: '有今天的' } })
    assert.deepEqual(M.panelCounts({ view: null }), {})
  })

  test('总览：任务列表只列近 24 小时失败的，排在进行中的前面；大脑与渠道异常只在系统状态出现一次', () => {
    const jobs = [{ id: 'job-1', title: '每日备份', recentRuns: [{ status: 'failed', slot: iso(2026, 11, 19, 23, 30) }] }]
    const v = view({
      running: [{ id: 'w-run', title: '在跑', state: 'running', createdAt: iso(2026, 11, 20, 0, 8) }],
      done: { items: [{ id: 'w-fail', title: '跑回归', state: 'failed', updatedAt: iso(2026, 11, 20, 0, 5) }], page: 1, pages: 1 },
    })
    const base = { view: v, failedWorks: v.board.done.items, jobs, now: AFTER_MIDNIGHT }
    const ok = M.overviewSections({ ...base, settings: settings({ brain: { state: 'ready' } }) })
    assert.deepEqual(
      ok.sections.find((s) => s.key === 'tasks').items.map((i) => i.key),
      ['work:w-fail', 'job:job-1', 'work:w-run'],
    )

    const broken = M.overviewSections({
      ...base,
      settings: settings({
        brain: { state: 'error', reason: '大脑版本过低' },
        channels: [{ kind: 'wechat', name: '微信', enabled: true, state: 'error', lastInboundAt: 123 }],
      }),
    })
    const tasks = broken.sections.find((s) => s.key === 'tasks').items.map((i) => i.key)
    assert.deepEqual(tasks, ['work:w-fail', 'job:job-1', 'work:w-run'])
    const status = broken.sections.find((s) => s.key === 'status').items
    assert.deepEqual(
      status.map((i) => [i.label, i.tone, i.href]),
      [
        ['大脑版本过低', 'bad', '#/assistant/settings/brain'],
        ['微信连接异常', 'bad', '#/assistant/settings/channel/wechat'],
      ],
    )
    // 未就绪（加载中）与连接中的渠道标黄；已连接、未启用的渠道不出现
    const warn = M.overviewSections({
      ...base,
      settings: settings({
        brain: { state: 'loading' },
        channels: [
          { kind: 'feishu', name: '飞书', enabled: true, state: 'connecting' },
          { kind: 'wechat', name: '微信', enabled: false },
        ],
        voice: { enabled: true, inCall: true },
      }),
    })
    assert.deepEqual(
      warn.sections.find((s) => s.key === 'status').items.map((i) => i.label),
      ['大脑加载中', '飞书连接中', '语音通话中'],
    )
    // 早于 24 小时的失败不出现；只有异常时也不是空态
    assert.deepEqual(M.overviewSections({ failedWorks: [{ id: 'old', state: 'failed', updatedAt: iso(2026, 11, 10, 0, 0) }], jobs: [], now: DAY }).sections, [])
  })
}

// ===== assistant-notify =====
{
  // provenance: synthetic — mock assistant.view payloads conforming to the browser notification spec.

  const ALL_CHANNELS_ON = {
    notification: true,
    sound: true,
    volume: 80,
    events: { decision: true, reply: true, complete: true },
  }

  function makeView({ turns = [], doneItems = [], donePage = 1, actions = [] } = {}) {
    return {
      conversation: { busy: false, turns, nextBefore: null },
      board: { pending: [], running: [], done: { items: doneItems, page: donePage, pages: 2 } },
      actions,
    }
  }

  test('plainText：去掉 Markdown 标记，压成一行', () => {
    const samples = [
      ['```js\nconst x = 1;\n```\n已完成 **构建** 与 `测试`', 'const x = 1; 已完成 构建 与 测试'],
      ['# 标题\n\n> 引用行\n> > 嵌套引用\n- 项目一\n2. 项目二\n---', '标题 引用行 嵌套引用 项目一 项目二'],
      ['查看 [文档](https://example.com) 和 ![截图](a.png)', '查看 文档 和 截图'],
      ['保留 __粗体__ ~~删除线~~ *斜体* _下划线_ 与多行   空白\n\t换行', '保留 粗体 删除线 斜体 下划线 与多行 空白 换行'],
      ['   ~~~\nfoo\n~~~\n***\n___\n结束', 'foo 结束'],
      [null, ''],
      ['', ''],
    ]
    for (const [input, expected] of samples) {
      assert.equal(plainText(input), expected)
    }

    // noticeBody：去 Markdown 后按 60 字截断并加「…」
    const sixty = '字'.repeat(60)
    assert.equal(noticeBody(sixty), sixty)
    assert.equal(noticeBody(`${sixty}多`), `${sixty}…`)
    assert.equal(noticeBody('**你好** 世界', 4), '你好 世…')
  })

  test('readPrefs 容错与默认值归一化、hasAnyNotifyChannel 判定', () => {
    assert.equal(NOTIFY_STORAGE_KEY, 'agent-mesh:assistant-notify')
    assert.deepEqual(readPrefs(null), DEFAULT_PREFS)
    assert.deepEqual(readPrefs(undefined), DEFAULT_PREFS)
    assert.deepEqual(readPrefs(''), DEFAULT_PREFS)
    assert.deepEqual(readPrefs('{broken json'), DEFAULT_PREFS)
    assert.deepEqual(readPrefs('[]'), DEFAULT_PREFS)
    assert.deepEqual(readPrefs(123), DEFAULT_PREFS)

    assert.deepEqual(
      readPrefs(
        JSON.stringify({
          notification: true,
          sound: 'yes',
          volume: 140.4,
          events: { decision: false, reply: 'nope' },
        }),
      ),
      {
        notification: true,
        sound: false,
        volume: 100,
        events: { decision: false, reply: true, complete: true },
      },
    )
    assert.equal(readPrefs({ volume: -20 }).volume, 0)
    assert.equal(readPrefs({ volume: Number.NaN }).volume, 60)

    assert.equal(hasAnyNotifyChannel(DEFAULT_PREFS), false)
    assert.equal(hasAnyNotifyChannel({ notification: false, sound: false }), false)
    assert.equal(hasAnyNotifyChannel({ notification: true, sound: false }), true)
    assert.equal(hasAnyNotifyChannel({ notification: false, sound: true }), true)
    assert.equal(
      hasAnyNotifyChannel({
        notification: true,
        sound: true,
        events: { decision: false, reply: false, complete: false },
      }),
      false,
    )
  })

  test('notifyEvents：首次只记基线不提醒，相同 view 不重复提醒', () => {
    const view = makeView({
      turns: [{ id: 't1', origin: 'user', input: '你好', reply: '在的', quiet: false }],
      doneItems: [{ id: 'w1', title: '查磁盘', state: 'done', conclusion: '剩 120 GB' }],
      actions: [{ id: 'a1', title: '部署确认', questions: [{ id: 'q1', kind: 'approval', prompt: '确认部署？' }] }],
    })

    const first = notifyEvents(null, view, ALL_CHANNELS_ON)
    assert.deepEqual(first.notices, [])
    assert.deepEqual(first.state, {
      replyId: 't1',
      seenActionIds: ['a1'],
      doneIds: ['w1'],
    })

    const second = notifyEvents(first.state, view, ALL_CHANNELS_ON)
    assert.deepEqual(second.notices, [])
    assert.deepEqual(second.state, first.state)
  })

  test('notifyEvents：三类事件触发、标题正文与 tag/target 映射', () => {
    const base = notifyEvents(null, makeView(), ALL_CHANNELS_ON)

    const nextView = makeView({
      actions: [
        { id: 'act-1', title: '清理日志', questions: [{ id: 'q1', prompt: '是否删除 **30 天前** 日志？' }] },
        { id: 'act-2', title: '升级依赖', questions: [{ question: '是否允许升级？' }] },
        { id: 'act-3', title: '重启服务', brief: '重启后恢复监听' },
      ],
      turns: [{ id: 'turn-2', origin: 'backflow', reply: '## 进展\n已完成 **部署**。', quiet: false }],
      doneItems: [
        { id: 'w-done', title: '同步配置', state: 'done', conclusion: '三节点已一致' },
        { id: 'w-fail', title: '跑回归', state: 'failed', conclusion: '超时退出' },
        { id: 'w-cancel', title: '导出日志', state: 'canceled', conclusion: '' },
      ],
    })

    const res = notifyEvents(base.state, nextView, ALL_CHANNELS_ON)
    assert.equal(res.notices.length, 7)

    const [d1, d2, d3, reply, c1, c2, c3] = res.notices
    assert.equal(d1.type, 'decision')
    assert.equal(d1.title, '需要你决定')
    assert.equal(d1.body, '清理日志：是否删除 30 天前 日志？')
    assert.equal(d1.tag, 'agent-mesh-decide-act-1')
    assert.equal(d1.target, '#/assistant')

    assert.equal(d2.body, '升级依赖：是否允许升级？')
    assert.equal(d3.body, '重启服务：重启后恢复监听')

    assert.equal(reply.type, 'reply')
    assert.equal(reply.title, '助理回复了')
    assert.equal(reply.body, '进展 已完成 部署。')
    assert.equal(reply.tag, 'agent-mesh-reply')
    assert.equal(reply.renotify, true)
    assert.equal(reply.target, '#/assistant')

    assert.equal(c1.type, 'complete')
    assert.equal(c1.title, '任务完成')
    assert.equal(c1.body, '同步配置：三节点已一致')
    assert.equal(c1.tag, 'agent-mesh-work-w-done')
    assert.equal(c1.target, '#/assistant/tasks')

    assert.equal(c2.title, '任务失败')
    assert.equal(c2.body, '跑回归：超时退出')

    assert.equal(c3.title, '任务已取消')
    assert.equal(c3.body, '导出日志')
  })

  test('notifyEvents：事件开关控制三类事件，关闭后系统通知和提示音都不触发', () => {
    const base = notifyEvents(null, makeView(), ALL_CHANNELS_ON)
    const nextView = makeView({
      actions: [{ id: 'a1', title: '审批', brief: '确认' }],
      turns: [{ id: 't1', reply: '收到', quiet: false }],
      doneItems: [{ id: 'w1', title: '构建', state: 'done' }],
    })

    const onlyReply = notifyEvents(base.state, nextView, {
      ...ALL_CHANNELS_ON,
      events: { decision: false, reply: true, complete: false },
    })
    assert.deepEqual(
      onlyReply.notices.map((n) => n.type),
      ['reply'],
    )

    const none = notifyEvents(base.state, nextView, {
      ...ALL_CHANNELS_ON,
      events: { decision: false, reply: false, complete: false },
    })
    assert.deepEqual(none.notices, [])
    // 基线仍然推进，后续重开开关不会补弹旧事件
    const afterReopen = notifyEvents(none.state, nextView, ALL_CHANNELS_ON)
    assert.deepEqual(afterReopen.notices, [])
  })

  test('notifyEvents：页面可见且在助理对话页时不提醒，其余情况照常提醒', () => {
    const base = notifyEvents(null, makeView(), ALL_CHANNELS_ON)
    const nextView = makeView({ turns: [{ id: 't2', reply: '已完成', quiet: false }] })

    // 仅开系统通知：可见且在助理对话页 -> 不弹系统通知，notices 为空
    const onlySystem = { notification: true, sound: false, events: { decision: true, reply: true, complete: true } }
    const suppressed = notifyEvents(base.state, nextView, onlySystem, { visible: true, onAssistantChat: true })
    assert.deepEqual(suppressed.notices, [])

    // 系统通知和提示音全开：可见且在助理对话页 -> 用户正看着，什么都不触发，但基线照常推进
    const watching = notifyEvents(base.state, nextView, ALL_CHANNELS_ON, { visible: true, onAssistantChat: true })
    assert.deepEqual(watching.notices, [])
    assert.equal(watching.state.replyId, 't2')

    // 页面不可见（即使在助理页）-> 弹系统通知
    const hidden = notifyEvents(base.state, nextView, onlySystem, { visible: false, onAssistantChat: true })
    assert.equal(hidden.notices.length, 1)
    assert.equal(hidden.notices[0].channels.notification, true)

    // 页面可见但在其他页（如总览或助理任务页）-> 弹系统通知
    const otherPage = notifyEvents(base.state, nextView, onlySystem, { visible: true, onAssistantChat: false })
    assert.equal(otherPage.notices.length, 1)
    assert.equal(otherPage.notices[0].channels.notification, true)
  })

  test('notifyEvents：答掉的动作移出基线，静默轮与空回复不算回复，非第 1 页已结束任务不触发', () => {
    const s0 = notifyEvents(
      null,
      makeView({
        turns: [{ id: 't1', reply: '初始回复', quiet: false }],
        actions: [{ id: 'a1', title: '待答一', brief: '说明' }],
        doneItems: [{ id: 'w1', title: '旧任务', state: 'done' }],
      }),
      ALL_CHANNELS_ON,
    )

    // 1) a1 被答掉从列表消失；同时新来一条静默轮与一条无回复轮次；且已结束翻到第 2 页
    const s1 = notifyEvents(
      s0.state,
      makeView({
        turns: [
          { id: 't1', reply: '初始回复', quiet: false },
          { id: 't2', origin: 'patrol', reply: '静默不应通知', quiet: true },
          { id: 't3', origin: 'user', input: '处理中', reply: '', quiet: false },
        ],
        actions: [],
        doneItems: [{ id: 'w-page2', title: '更早任务', state: 'done' }],
        donePage: 2,
      }),
      ALL_CHANNELS_ON,
    )
    assert.deepEqual(s1.notices, [])
    assert.deepEqual(s1.state.seenActionIds, [])
    assert.equal(s1.state.replyId, 't1')
    assert.deepEqual(s1.state.doneIds, ['w1'])

    // 2) 若再次出现 a1（或新动作），因为已移出基线会再次提醒；翻回第 1 页旧 w1 不重复
    const s2 = notifyEvents(
      s1.state,
      makeView({
        turns: [
          { id: 't1', reply: '初始回复', quiet: false },
          { id: 't2', origin: 'patrol', reply: '静默不应通知', quiet: true },
        ],
        actions: [{ id: 'a1', title: '再次出现', brief: '确认' }],
        doneItems: [{ id: 'w1', title: '旧任务', state: 'done' }],
        donePage: 1,
      }),
      ALL_CHANNELS_ON,
    )
    assert.deepEqual(
      s2.notices.map((n) => `${n.type}:${n.id}`),
      ['decision:a1'],
    )

    // 3) 首次见到的是第 2 页时 doneIds 为 null，后续首次切回第 1 页只记基线不误报
    const p2First = notifyEvents(null, makeView({ doneItems: [{ id: 'w-old', title: '旧', state: 'done' }], donePage: 2 }), ALL_CHANNELS_ON)
    assert.equal(p2First.state.doneIds, null)
    assert.equal(notifyCandidates(makeView({ doneItems: [{ id: 'w-old', title: '旧', state: 'done' }], donePage: 2 })).done, null)
    const p1Later = notifyEvents(p2First.state, makeView({ doneItems: [{ id: 'w1', title: '首屏', state: 'done' }], donePage: 1 }), ALL_CHANNELS_ON)
    assert.deepEqual(p1Later.notices, [])
    assert.deepEqual(p1Later.state.doneIds, ['w1'])
  })

  test('源码结构：Service Worker 处理通知点击与静态缓存（不拦 /api）、运行层从根目录注册且不带图标', () => {
    const swSrc = webSource('sw.js')
    assert.match(swSrc, /notificationclick/)
    assert.match(swSrc, /agent-mesh-open/)
    // 缓存静态资源；/api 与非 GET 请求在 staticPath 里直接放行，缓存行为见 web-console 的 PWA 用例
    assert.ok(hasCode(swSrc, "addEventListener('fetch'"))
    assert.ok(hasCode(swSrc, "path === 'api' || path.startsWith('api/')"))

    const runtimeSrc = webSource('features/assistant/assistant-notify.js')
    assert.ok(hasCode(runtimeSrc, "register('/sw.js'"))
    assert.doesNotMatch(runtimeSrc, /\bicon\s*:/)

    const cardSrc = webSource('features/assistant/AssistantSettings.jsx')
    assert.match(cardSrc, /发送测试通知/)
    assert.match(cardSrc, /试听/)
    assert.match(cardSrc, /当前设备/)
  })
}

// ===== assistant-panels =====
{
  // provenance: synthetic — mock data testing assistant 5 read-only panel pure models & source structure.

  const NOW = new Date(2026, 11, 19, 10, 30, 0).getTime()

  test('到期状态', () => {
    const future = formatDueStatus(new Date(2026, 11, 19, 14, 0), NOW)
    assert.deepEqual(future, { text: '14:00', overdue: false })

    const overdue = formatDueStatus(new Date(2026, 11, 19, 9, 0), NOW)
    assert.deepEqual(overdue, { text: '已过期 · 09:00', overdue: true })
  })

  test('状态、紧急度、触发方式、来源与配置文案', () => {
    assert.equal(PANEL_POLL_MS, 30000)
    assert.equal(PANEL_PAGE_SIZE, 20)

    assert.equal(todoStatusMeta('open').label, '进行中')
    assert.equal(todoStatusMeta('done').label, '已完成')
    assert.equal(todoStatusMeta('cancelled').label, '已取消')
    assert.equal(todoStatusMeta('canceled').label, '已取消')
    assert.equal(todoStatusMeta('expired').label, '已过期')

    assert.equal(noteStatusMeta({ status: 'removed' }, NOW).label, '已删除')
    assert.equal(noteStatusMeta({ expiresAt: new Date(NOW - 1000).toISOString() }, NOW).label, '已过期')
    assert.equal(noteStatusMeta({ expiresAt: new Date(NOW + 60000).toISOString() }, NOW).label, '有效')

    assert.equal(patrolTriggerLabel('slot'), '例行')
    assert.equal(patrolTriggerLabel('due'), '待办到点')
    assert.equal(patrolTriggerLabel('inbox'), '紧急收件')

    assert.equal(toolLabel('work_create'), '派发任务')
    assert.equal(toolLabel('custom_tool'), 'custom_tool')

    // 下次巡查：后端给北京时间 HH:mm，已过的时点是明天的
    assert.equal(nextPatrolText('18:00', Date.parse('2026-12-20T09:30:00+08:00')), '18:00')
    assert.equal(nextPatrolText('09:00', Date.parse('2026-12-20T22:30:00+08:00')), '明天 09:00')
    assert.equal(nextPatrolText(null), '')

    assert.equal(recallBudgetLabel('mid'), '适中')
  })

  test('列表排序：收件箱未过目优先、待办升/倒序、便签排序', () => {
    const inbox = sortInboxItems([
      { id: 'seen-new', seen: true, created: '2026-12-19T10:00:00Z' },
      { id: 'unseen-old', seen: false, created: '2026-12-19T08:00:00Z' },
      { id: 'unseen-new', seen: false, created: '2026-12-19T09:00:00Z' },
      { id: 'seen-old', seen: true, created: '2026-12-19T07:00:00Z' },
    ])
    assert.deepEqual(
      inbox.map((x) => x.id),
      ['unseen-new', 'unseen-old', 'seen-new', 'seen-old'],
    )

    const openTodos = sortOpenTodos([
      { id: 't2', remindAt: '2026-12-19T14:00:00Z', createdAt: '2026-12-19T01:00:00Z' },
      { id: 't1', remindAt: '2026-12-19T09:00:00Z', createdAt: '2026-12-19T02:00:00Z' },
    ])
    assert.deepEqual(
      openTodos.map((x) => x.id),
      ['t1', 't2'],
    )

    const closedTodos = sortClosedTodos([
      { id: 'c1', closedAt: '2026-12-18T10:00:00Z' },
      { id: 'c2', closedAt: '2026-12-19T10:00:00Z' },
    ])
    assert.deepEqual(
      closedTodos.map((x) => x.id),
      ['c2', 'c1'],
    )

    const activeNotes = sortActiveNotes([
      { id: 'n1', updatedAt: '2026-12-18T10:00:00Z' },
      { id: 'n2', updatedAt: '2026-12-19T10:00:00Z' },
    ])
    assert.deepEqual(
      activeNotes.map((x) => x.id),
      ['n2', 'n1'],
    )

    const endedNotes = sortEndedNotes([
      { id: 'e1', expiresAt: '2026-12-18T10:00:00Z' },
      { id: 'e2', status: 'removed', removedAt: '2026-12-19T10:00:00Z' },
    ])
    assert.deepEqual(
      endedNotes.map((x) => x.id),
      ['e2', 'e1'],
    )
  })

  test('groupTools 按约定顺序分组并省略空组', () => {
    const grouped = groupTools([
      { group: '其他', name: 'stay_quiet', description: '静默', origins: ['patrol'] },
      { group: '派发任务', name: 'work_create', description: '派发', origins: ['user', 'schedule'] },
      { group: '收件箱', name: 'inbox_list', description: '列表', origins: ['user'] },
      { group: '派发任务', name: 'work_propose', description: '提议', origins: ['backflow', 'patrol'] },
      { group: '扩展', name: 'custom_tool', description: '自定义', origins: ['user'] },
    ])
    assert.deepEqual(
      grouped.map((g) => g.group),
      ['派发任务', '收件箱', '扩展', '其他'],
    )
    assert.deepEqual(
      grouped[0].items.map((x) => x.name),
      ['work_create', 'work_propose'],
    )
  })

  test('面板归一化与页面源码写入口检查', () => {
    assert.deepEqual(normalizeInboxPanel(null), { items: [], page: 1, pages: 1 })
    assert.deepEqual(normalizeTodosPanel(null), { open: [], closed: { items: [], page: 1, pages: 1 } })
    assert.deepEqual(normalizeNotesPanel(null), { active: [], ended: { items: [], page: 1, pages: 1 } })
    assert.equal(normalizePatrolPanel(null).next, null)

    const src = webSource('features/assistant/AssistantPanels.jsx')
    assert.match(src, /收件箱是空的/)
    assert.match(src, /没有待办[\s\S]*没有便签/)
    const settings = webSource('features/assistant/AssistantSettings.jsx')
    assert.match(settings, /已自定义/)
    // 面板只经待办与便签、定时任务、设置三条编辑命令写入，不直接拼请求
    for (const page of [src, settings]) assert.doesNotMatch(page, /sendAssistantTurn|submitAssistantAnswer|stopAssistantWork|assistantRequest|fetch\(/)
  })

  test('页面源码：各面板共用条目与属性行，电话图标直接拨通', async () => {
    // 条目、属性行、分段只在 AssistantKit 里定义一次，面板页不自造卡片
    const pages = ['AssistantPanels', 'AssistantTasks', 'AssistantSchedules', 'AssistantSettings'].map((name) => [
      name,
      webSource(`features/assistant/${name}.jsx`),
    ])
    for (const [name, src] of pages) {
      assert.ok(hasCode(src, "from './AssistantKit.jsx'"), name)
      assert.match(src, /<PanelLayers/, name)
      assert.doesNotMatch(src, /ui\/card['"]|shadow-card|role="tab"/, name)
    }
    assert.match(webSource('features/assistant/AssistantPanels.jsx'), /现在没有要你关心的事/)
    // 列表在详情下面保持挂载，返回后筛选、页码、滚动位置都在
    assert.ok(hasCode(webSource('features/assistant/AssistantKit.jsx'), 'data-panel-scroll="true" inert={Boolean(detail)}'))

    const tasks = webSource('features/assistant/AssistantTasks.jsx')
    for (const text of ['等你决定', '进行中', '已完成', '已失败', '已取消', '结论', '任务内容', '停止任务']) {
      assert.match(tasks, new RegExp(text), `任务页包含「${text}」`)
    }
    // 触屏上停止任务先确认
    assert.match(tasks, /pointer: coarse/)

    const schedules = webSource('features/assistant/AssistantSchedules.jsx')
    assert.match(schedules, /fmtShort/)
    assert.doesNotMatch(schedules, /fetch\(/)

    const chat = webSource('features/assistant/Assistant.jsx')
    assert.ok(hasCode(chat, 'if (!voiceActive) void startVoiceCall()'))
    assert.match(chat, /entry\.bar &&[\s\S]*<AssistantVoiceBar\s[\s\S]*visible: entry\.call/)
    const composer = webSource('features/assistant/AssistantComposer.jsx')
    assert.ok(hasCode(composer, "aria-label={voice.active ? '展开通话条' : '语音通话'}"))
    assert.match(composer, /onClick=\{voice\.onOpen\}[\s\S]{0,120}<Phone /)
    // 拨打只有这一个入口，通话条里没有另一个拨打按钮
    assert.doesNotMatch(webSource('features/assistant/AssistantVoiceBar.jsx'), /startVoiceCall/)

    const css = webSource('styles.css')
    assert.match(css, /@media \(pointer:coarse\)\{[\s\S]*\.assistant-menu-item\{min-height:44px\}/)
    // 开关的外层包一层 44×44 命中区，内部小控件用伪元素把可点范围撑满
    assert.match(css, /\.assistant-switch-hit\{[^}]*min-width:44px[^}]*min-height:44px/)
    assert.match(css, /\.assistant-switch-hit>\[data-slot="switch"\]::after\{[^}]*inset:-13px -6px/)
    // 面板顶栏的关闭按钮与标题按钮在触屏上不小于 44px（带 data-button 的优先级要压过全局 40px）
    assert.match(css, /\.nav-control\{width:var\(--control-h-touch\);height:var\(--control-h-touch\)/)
  })

  test('渠道标签与设定状态，保留最后收到时间、错误和推送模式', () => {
    const channels = [{ kind: 'wechat', name: '微信', enabled: true, state: 'error', lastError: '断开', lastInboundAt: 123 }]
    const settings = normalizeSettingsPanel({ channels })
    assert.deepEqual(settings.channels, channels)
    assert.deepEqual(normalizeSettingsPanel(null).channels, [])
    // 没有显示名说明渠道已经移除，不列出来
    assert.deepEqual(normalizeSettingsPanel({ channels: [{ kind: 'loop', name: '回环' }, { kind: 'removed' }] }).channels, [{ kind: 'loop', name: '回环' }])
    assert.equal(channelStateLabel(channels[0]), '连接异常')
    assert.equal(channelStateLabel({ enabled: true, state: 'connected' }), '已连接')
    assert.equal(channelStateLabel({ enabled: false, state: 'stopped' }), '未启用')
  })

  test('设定面板的大脑：缺省为加载中，带上版本、模型与未加载原因', () => {
    assert.deepEqual(normalizeSettingsPanel(null).brain, { state: 'loading', version: '', model: '', reason: '', contextTokens: null, compactedAt: null })
    const brain = normalizeSettingsPanel({
      brain: { engine: 'dsh', state: 'error', version: '0.3.0-rc.4', model: 'gemini-helium', reason: '大脑版本 0.2.0，配置要求 0.3.0', contextTokens: 1200 },
    }).brain
    assert.equal(brain.state, 'error')
    assert.equal(brain.reason, '大脑版本 0.2.0，配置要求 0.3.0')
    assert.equal(brain.contextTokens, 1200)
    assert.equal(brainStateLabel('ready'), '已就绪')
    assert.equal(brainStateLabel('error'), '未加载')
  })

  test('运行日志：等级、来源、重复次数写成一行，坏条目丢弃，请求带等级', async () => {
    const { normalizeLogsPanel, LOG_FILTERS } = await import('../apps/web/src/features/assistant/assistant-panels-model.js')
    const { fetchAssistantPanel } = await import('../apps/web/src/features/assistant/assistant-api.js')
    assert.deepEqual(LOG_FILTERS, [
      ['all', '全部'],
      ['error', '错误'],
      ['warn', '警告'],
      ['info', '信息'],
    ])
    const at = Date.now()
    const view = normalizeLogsPanel({
      page: 1,
      pages: 3,
      items: [{ id: 'a', at, level: 'error', source: '微信', text: '发送失败', count: 3 }, { id: 'b', at, level: 'debug', text: 'x' }, null],
    })
    assert.equal(view.pages, 3)
    assert.deepEqual(
      view.items.map(({ key, tone, text, sub }) => ({ key, tone, text, sub })),
      [{ key: 'a', tone: 'bad', text: '发送失败', sub: '错误 · 微信 · 重复 3 次' }],
    )
    const sent = []
    await fetchAssistantPanel('logs', { page: 2, level: 'warn' }, async (_url, init) => {
      sent.push(JSON.parse(init.body).args)
      return Response.json({})
    })
    assert.deepEqual(sent, [{ panel: 'logs', page: 2, level: 'warn' }])
  })
}

// ===== 面板菜单与安全区 =====
// provenance: synthetic — 页面源码与样式的结构断言。
test('面板菜单单列，带角标，处理安全区', () => {
  const ws = webSource('features/assistant/AssistantWorkspace.jsx')
  // 顶栏：左侧「当前面板名 ▾」打开单列菜单；右侧筛选与关闭按钮，手机全屏时是「返回对话」
  assert.match(ws, /Popover\.Trigger/)
  assert.match(ws, /Popover\.Close/)
  assert.ok(hasCode(ws, '<MobileBack label="返回对话"'))
  // 抽屉按 Esc 关闭：监听挂在捕获阶段（Radix 在 document 冒泡阶段先卸载浮层，冒泡阶段再查就查不到了），
  // 捕获时页面里有 Radix 浮层（面板菜单）就只让 Radix 关菜单，没有才关抽屉；不能用 defaultPrevented 判断
  // （App.jsx 的全局快捷键监听会对 Escape 调 preventDefault）
  assert.ok(
    hasCode(
      ws,
      `if (event.key !== 'Escape') return
       if (document.querySelector('[data-radix-popper-content-wrapper]')) return
       close()`,
    ),
  )
  assert.ok(
    hasCode(
      ws,
      `window.addEventListener('keydown', onKey, true)
       return () => window.removeEventListener('keydown', onKey, true)`,
    ),
  )
  // Dialog 和右侧抽屉共用安全区。
  for (const edge of ['top', 'right', 'bottom', 'left']) assert.ok(ws.includes('var(--safe-' + edge + ')'))
  assert.match(ws, /Dialog\.Content\s+className=\{[^}]*assistant-fullscreen[^}]*SAFE_AREA_PADDING/)
  assert.match(ws, /assistant-drawer absolute inset-y-0 right-0[^\n]*\$\{SAFE_AREA_PADDING\}/)
  // 底部安全区由页面同色背景填满：#workspace 不留底部 inset，放在 #view 的内边距
  const css = webSource('styles.css')
  assert.doesNotMatch(css, /#workspace\{[^}]*var\(--safe-bottom\)/)
  assert.match(css, /#view\{padding-bottom:calc\(var\(--space-8\) \+ var\(--safe-bottom\)\)\}/)
  assert.match(css, /#view\{padding:var\(--space-4\);padding-bottom:calc\(var\(--space-4\) \+ var\(--safe-bottom\)\)\}/)
  assert.match(css, /#view\[data-assistant\]\{padding:0;padding-bottom:var\(--safe-bottom\)\}/)
})

// ===== 派出任务面板：孤立决策不崩溃 =====
// provenance: synthetic — 构造 workId 指向不存在任务的动作，符合 assistant.view 的 actions 契约。
test('孤立决策不会让派出任务面板崩溃', () => {
  const board = { pending: [], running: [], done: { items: [], page: 1, pages: 1 } }
  const view = normalizeAssistantView({
    conversation: { busy: false, turns: [] },
    board,
    actions: [{ id: 'a-orphan', kind: 'proposal', workId: 'work-missing', title: '部署确认', brief: '是否部署到生产？', createdAt: '2026-12-20T09:00:00Z' }],
  })
  const entries = pendingBoardEntries(view)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].key, 'action:a-orphan')
  assert.equal(entries[0].work, null)
  assert.equal(entries[0].action.title, '部署确认')

  const tasks = webSource('features/assistant/AssistantTasks.jsx')
  // 列表行与详情都按 entry.key 与可选链处理
  assert.ok(hasCode(tasks, 'entry.key === key'))
  assert.ok(hasCode(tasks, 'if (!work) {'))
  assert.ok(hasCode(tasks, 'work?.title || action?.title'))
  const items = webSource('features/assistant/AssistantWorkItems.jsx')
  assert.ok(hasCode(items, "entry.work?.title || entry.action?.title || '未命名任务'"))
  assert.ok(hasCode(items, 'entry.work?.createdAt ?? entry.action?.createdAt'))
  assert.equal(pendingEntryHref(entries[0]), '#/assistant/tasks/action/a-orphan')
})

// provenance: synthetic — 浏览器尺寸样本与组件结构，不调用线上服务。
test('主屏高度仅竖屏补足，安全区每边只有一个 env 入口', async () => {
  const { appHeight } = await import('../apps/web/src/lib/viewport.js')
  assert.equal(appHeight(430, 839, 932), 932)
  assert.equal(appHeight(430, 932, 932), 932)
  assert.equal(appHeight(430, 940, 932), 940)
  assert.equal(appHeight(932, 430, 932), 430)
  const css = webSource('styles.css')
  const tokens = webSource('tokens.css')
  assert.equal(tokens.match(/env\(safe-area-inset-/g).length, 4)
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    assert.ok(tokens.includes('--safe-' + edge + ':env(safe-area-inset-' + edge + ', 0px)'))
  }
  assert.doesNotMatch(css, /\.drawer-head[^{]*\{[^}]*--safe-top/)
  assert.match(css, /#workspace,\.drawer\[data-mobile-fullscreen\]\{[^}]*height:var\(--app-height,100lvh\)/)
  assert.ok(hasCode(webSource('lib/viewport.js'), 'if (!standalone.matches) return'))
})

test('顶栏靠右、面板恢复、对话浮层与统一 SVG', () => {
  const header = webSource('app/Header.jsx')
  assert.match(header, /topbar-actions ml-auto flex shrink-0[\s\S]*<ThemeIcon[\s\S]*aria-label="打开助理面板"[\s\S]*<PanelRightOpen/)
  assert.ok(hasCode(webSource('app/App.jsx'), 'onAssistant && !layout.panel ? layout.open'))
  const layout = webSource('features/assistant/useAssistantLayout.js')
  for (const code of ['key: panelKey, open: true', 'lastAssistantPanel(prefs)']) assert.ok(hasCode(layout, code), code)
  const chat = webSource('features/assistant/Assistant.jsx')
  assert.match(
    chat,
    /data-assistant-overlay=""\s+className="absolute inset-x-3 bottom-2[^"]*50dvh[\s\S]*<AssistantVoiceBar[\s\S]*<AssistantActionCard[\s\S]*<AssistantTaskStrip/,
  )
  assert.ok(hasCode(chat, 'actions.some((action) => !collapsedActions.has(action.id))'))
  assert.match(chat, /<CollapseIcon/)
  assert.match(webSource('features/assistant/AssistantTaskStrip.jsx'), /href="#\/assistant\/tasks"/)
  const icons = webSource('components/icons/Navigation.jsx')
  assert.match(icons, /viewBox="0 0 24 24"[\s\S]*stroke="currentColor"/)
  for (const name of ['BackIcon', 'CloseIcon', 'CollapseIcon']) assert.ok(icons.includes('export function ' + name))
  assert.ok(hasCode(webSource('components/MobileBack.jsx'), '<BackIcon />'))
  for (const file of [
    'components/Drawer',
    'features/assistant/AssistantWorkspace',
    'components/ui/dialog',
    'components/ui/sheet',
    'features/tasks/TaskInspector',
    'features/tasks/Tasks',
  ]) {
    assert.ok(hasCode(webSource(`${file}.jsx`), '<CloseIcon />'), file)
  }
})

test('识别 iPhone、iPod 与桌面 UA 的 iPadOS', async () => {
  const { isIOS } = await import('../apps/web/src/lib/viewport.js')
  for (const userAgent of ['Mozilla/5.0 (iPhone)', 'Mozilla/5.0 (iPod)', 'Mozilla/5.0 (iPad)']) {
    assert.equal(isIOS({ userAgent }), true)
  }
  const desktop = { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel' }
  assert.equal(isIOS({ ...desktop, maxTouchPoints: 5 }), true)
  assert.equal(isIOS({ ...desktop, maxTouchPoints: 0 }), false)
  for (const platform of ['Linux armv8l', 'MacIntel']) {
    assert.equal(isIOS({ userAgent: 'Mozilla/5.0 (Android)', platform, maxTouchPoints: 5 }), false)
  }
})

test('仅 iOS 主屏写入视口补高变量', async (t) => {
  const { setupViewport } = await import('../apps/web/src/lib/viewport.js')
  const style = new Map()
  const events = { addEventListener() {} }
  const props = {
    navigator: { userAgent: 'Mozilla/5.0 (Android)', platform: 'Linux armv8l', maxTouchPoints: 5 },
    matchMedia: () => ({ matches: true, ...events }),
    window: events,
    document: {
      documentElement: { style: { setProperty: (key, value) => style.set(key, value), removeProperty: (key) => style.delete(key) } },
    },
    innerWidth: 430,
    innerHeight: 839,
    screen: { height: 932 },
  }
  for (const [key, value] of Object.entries(props)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => (descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]))
  }
  setupViewport()
  assert.equal(style.has('--app-height'), false)
  props.navigator.userAgent = 'Mozilla/5.0 (iPhone)'
  setupViewport()
  assert.equal(style.get('--app-height'), '932px')
})

test('定时表单：现网规则能还原，保存出的规则服务端认得且读法一致', async () => {
  const { buildRrule, NEW_SCHEDULE, rruleText, scheduleForm, scheduleFormError } = await import('../apps/web/src/features/assistant/automation-model.js')
  const { parseRrule } = await import('../packages/assistant/automation/lib/rrule.js')
  const now = Date.parse('2026-12-22T20:00:00Z')
  const head = 'DTSTART;TZID=Asia/Shanghai:20261222T093000\nRRULE:'
  for (const [rule, text] of [
    ['FREQ=DAILY', '每天 09:30'],
    ['FREQ=DAILY;BYHOUR=8,22;BYMINUTE=0', '每天 08:00、22:00'],
    ['FREQ=WEEKLY;BYDAY=SU', '每周日 09:30'],
    ['FREQ=WEEKLY', '每周二 09:30'],
    ['FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR', '每周一、二、三、四、五 09:30'],
    ['FREQ=HOURLY;INTERVAL=2', '每 2 小时第 30 分'],
  ]) {
    const form = scheduleForm(head + rule)
    assert.notEqual(form.repeat, 'keep', rule)
    assert.equal(scheduleFormError(form), '')
    const built = buildRrule(form, now)
    parseRrule(built)
    assert.equal(rruleText(built), text)
    assert.match(built, /^DTSTART;TZID=Asia\/Shanghai:20261223T/, '起点是北京时间当天')
  }
  for (const rule of ['FREQ=DAILY;COUNT=3', 'FREQ=DAILY;INTERVAL=2', 'FREQ=MINUTELY;INTERVAL=5', 'FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30'])
    assert.equal(scheduleForm(head + rule).repeat, 'keep', rule)
  assert.match(scheduleFormError({ ...NEW_SCHEDULE, repeat: 'weekly' }), /星期/)
  assert.match(scheduleFormError({ ...NEW_SCHEDULE, times: ['08:00', '09:30'] }), /分钟/)
  assert.match(scheduleFormError({ ...NEW_SCHEDULE, times: [''] }), /时间/)
})

test('编辑页的上一级、输入框时间和修改记录的读法', async () => {
  const { assistantParentHref, toTimeInput } = await import('../apps/web/src/features/assistant/assistant-model.js')
  const { settingName, settingValue } = await import('../apps/web/src/features/assistant/assistant-panels-model.js')
  assert.equal(assistantParentHref('todos', ['t-1', 'edit']), '#/assistant/todos/t-1')
  assert.equal(assistantParentHref('notes', ['new']), '#/assistant/notes')
  assert.equal(assistantParentHref('settings', ['persona', 'rules', 'edit']), '#/assistant/settings/persona/rules')
  assert.equal(assistantParentHref('settings', ['history', 'a']), '#/assistant/settings/history')
  assert.equal(toTimeInput('2026-12-22T17:30:00Z'), '2026-12-23T01:30')
  assert.equal(toTimeInput(null), '')
  assert.equal(settingName('channels.wechat.enabled', [{ kind: 'wechat', name: '微信' }]), '微信')
  assert.equal(settingValue('patrol.times', ['08:00', '21:00']), '08:00、21:00')
  assert.equal(settingValue('persona', false), '默认')
})
