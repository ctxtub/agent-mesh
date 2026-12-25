// provenance: synthetic — 前端模型与页面源码的结构断言，输入为符合 assistant.view 公开契约的合成记录。
// 公开 dispatchStatus 在 Web 模型与各入口的状态呈现、缺字段时按 state、
// 状态优先级（dispatchStatus 优先于 state）、内部元数据不透传、不新增重新提交动作、
// 通知标题对明确的 not-submitted 不称任务失败、计数不因 dispatchStatus 重复。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assistantSummaryCounts,
  DISPATCH_STATUSES,
  normalizeAssistantView,
  overviewSections,
  pendingBoardEntries,
  pendingEntryMeta,
  recentFailedWorks,
  runningBoardWorks,
  WORK_STATES,
  workNote,
  workStateMeta,
  workTag,
} from '../apps/web/src/features/assistant/assistant-model.js'
import { notifyCandidates } from '../apps/web/src/features/assistant/assistant-notify-model.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const NOW = new Date(2026, 11, 20, 10, 0, 0).getTime()
const iso = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).toISOString()
const view = (board = {}, actions = []) =>
  normalizeAssistantView({
    conversation: { busy: false, turns: [] },
    board: { pending: [], running: [], done: { items: [], page: 1, pages: 1 }, ...board },
    actions,
  })

test('dispatchStatus 标签与色调：派发中/已受理/待核对/未提交，优先于 state', () => {
  assert.deepEqual(Object.keys(DISPATCH_STATUSES).sort(), ['accepted', 'dispatching', 'not-submitted', 'verifying'])
  assert.deepEqual(DISPATCH_STATUSES.dispatching, { label: '派发中', tone: 'run' })
  assert.deepEqual(DISPATCH_STATUSES.accepted, { label: '已受理', tone: 'run' })
  assert.deepEqual(DISPATCH_STATUSES.verifying, { label: '待核对', tone: 'warn' })
  assert.deepEqual(DISPATCH_STATUSES['not-submitted'], { label: '未提交', tone: 'bad' })

  assert.deepEqual(workStateMeta('unknown', 'dispatching'), { label: '派发中', tone: 'run' })
  assert.deepEqual(workStateMeta('unknown', 'verifying'), { label: '待核对', tone: 'warn' })
  assert.deepEqual(workStateMeta('running', 'accepted'), { label: '已受理', tone: 'run' })
  assert.deepEqual(workStateMeta('waiting', 'accepted'), { label: '已受理', tone: 'run' })
  assert.deepEqual(workStateMeta('failed', 'not-submitted'), { label: '未提交', tone: 'bad' })
  // 每个映射返回副本，调用方改动不会污染表
  const meta = workStateMeta('running', 'accepted')
  meta.label = 'changed'
  assert.equal(DISPATCH_STATUSES.accepted.label, '已受理')
})

test('没有 dispatchStatus：按 WORK_STATES；非法值同样；未知 state 不展示内部值', () => {
  assert.deepEqual(workStateMeta('running'), { label: '进行中', tone: 'run' })
  assert.deepEqual(workStateMeta('waiting'), { label: '等你决定', tone: 'warn' })
  assert.deepEqual(workStateMeta('done'), { label: '已完成', tone: 'ok' })
  assert.deepEqual(workStateMeta('failed'), { label: '已失败', tone: 'bad' })
  assert.deepEqual(workStateMeta('canceled'), { label: '已取消', tone: 'na' })
  assert.deepEqual(workStateMeta('unknown'), { label: '结果未知', tone: 'warn' })
  assert.deepEqual(WORK_STATES.done, { label: '已完成', tone: 'ok' })

  for (const bogus of ['bogus', '', undefined, null, 0, {}, ['accepted']]) {
    assert.deepEqual(workStateMeta('running', bogus), { label: '进行中', tone: 'run' })
    assert.deepEqual(workStateMeta('failed', bogus), { label: '已失败', tone: 'bad' })
  }
  // 非法 state 不把内部值回显给页面
  assert.deepEqual(workStateMeta('dispatching'), { label: '未知', tone: 'na' })
  assert.deepEqual(workStateMeta('internal-state'), { label: '未知', tone: 'na' })
  assert.deepEqual(workStateMeta(undefined), { label: '未知', tone: 'na' })
})

test('accepted 与 done 区分：未终结为已受理，终态由 state 表达且普通 done 不显示徽标', () => {
  const accepted = workStateMeta('running', 'accepted')
  const done = workStateMeta('done')
  assert.notEqual(accepted.label, done.label)
  assert.notEqual(accepted.tone, done.tone)
  assert.equal(accepted.label, '已受理')
  assert.equal(done.label, '已完成')

  // 列表条目：未提交等公开状态写在摘要前，单一结果的分段里不重复写状态，混排时写明
  assert.equal(workNote({ state: 'done' }), '')
  assert.equal(workNote({ state: 'failed' }), '')
  assert.equal(workNote({ state: 'canceled' }), '')
  assert.equal(workNote({ state: 'failed' }, Date.now(), true), '已失败')
  assert.equal(workNote({ state: 'canceled' }, Date.now(), true), '已取消')
  assert.equal(workNote({ state: 'failed', dispatchStatus: 'not-submitted' }), '未提交')
  assert.equal(workNote({ state: 'unknown', dispatchStatus: 'verifying' }), '待核对')
})

test('verifying 显示待核对且页面不提供重新提交动作或按钮', () => {
  const f = ledgerLikeWork('verifying')
  assert.equal(f.dispatchStatus, 'verifying')
  assert.equal(workStateMeta(f.state, f.dispatchStatus).label, '待核对')

  const tasks = readFileSync(join(root, 'apps/web/src/features/assistant/AssistantTasks.jsx'), 'utf8')
  const panels = readFileSync(join(root, 'apps/web/src/features/assistant/AssistantPanels.jsx'), 'utf8')
  const model = readFileSync(join(root, 'apps/web/src/features/assistant/assistant-model.js'), 'utf8')
  for (const [name, src] of [
    ['AssistantTasks.jsx', tasks],
    ['AssistantPanels.jsx', panels],
    ['features/assistant/assistant-model.js', model],
  ]) {
    assert.doesNotMatch(src, /重新提交|再提交|重提|重新派发|retry|resubmit/i, `${name} 不得出现重新提交动作或文案`)
  }
  // 停止按钮只对进行中、待决策和等待复查开放；待核对的公开 state 为 unknown，既不可停止也不可重提
  assert.match(tasks, /const canStop = \['running', 'waiting', 'rechecking'\]\.includes\(work\.state\)/)
  assert.doesNotMatch(tasks, /<Button[^>]*>[^<]*(重新|再提交|重试)/)
})

function ledgerLikeWork(dispatchStatus) {
  const state = dispatchStatus === 'not-submitted' ? 'failed' : dispatchStatus === 'accepted' ? 'running' : 'unknown'
  return { id: `w-${dispatchStatus}`, title: '任务', state, dispatchStatus }
}

test('normalizeAssistantView 保留合法 dispatchStatus、没有时不补、丢弃内部元数据与非法项', () => {
  const raw = {
    conversation: { busy: false, turns: [] },
    board: {
      pending: [
        {
          id: 'w-verify',
          title: '待核对任务',
          brief: '说明',
          state: 'unknown',
          dispatchStatus: 'verifying',
          createdAt: 100,
          updatedAt: 200,
          conclusion: '派发待核对：尚未确认任务是否已派发，请勿重复提交',
          taskId: 'task-verify',
          timeline: [
            { at: 150, text: '待核对', raw: { secret: true } },
            { at: 160, text: 'ok' },
          ],
          dispatch: { key: 'op-secret', operation: 'work_create', scope: 'assistant' },
          delegationRef: 'delegation:secret',
          operationKey: 'op-secret',
          extra: 'drop',
        },
        {
          id: 'w-old',
          title: '无派发状态',
          state: 'waiting',
        },
        null,
        'bad',
        ['bad'],
      ],
      running: [
        { id: 'w-run', title: '已受理任务', state: 'running', dispatchStatus: 'accepted', delegationRef: 'delegation:x' },
        { id: 'w-bad-status', title: '坏状态', state: 'running', dispatchStatus: 'bogus' },
      ],
      done: {
        items: [
          { id: 'w-fail', title: '未提交任务', state: 'failed', dispatchStatus: 'not-submitted', conclusion: '未派发，可重新提交', dispatch: { key: 'k' } },
          { id: 'w-done', title: '完成', state: 'done', conclusion: '好了' },
        ],
        page: 1,
        pages: 1,
      },
    },
    actions: [],
  }
  const normalized = normalizeAssistantView(raw)
  assert.deepEqual(
    normalized.board.pending.map((w) => w.id),
    ['w-verify', 'w-old'],
  )
  assert.equal(normalized.board.pending[0].dispatchStatus, 'verifying')
  assert.equal(Object.hasOwn(normalized.board.pending[0], 'dispatch'), false)
  assert.equal(Object.hasOwn(normalized.board.pending[0], 'delegationRef'), false)
  assert.equal(Object.hasOwn(normalized.board.pending[0], 'operationKey'), false)
  assert.equal(Object.hasOwn(normalized.board.pending[0], 'extra'), false)
  assert.deepEqual(normalized.board.pending[0].timeline, [
    { at: 150, text: '待核对' },
    { at: 160, text: 'ok' },
  ])
  assert.deepEqual(normalized.board.pending[1], { id: 'w-old', title: '无派发状态', state: 'waiting', timeline: [] })
  assert.equal(normalized.board.running.length, 2)
  assert.equal(normalized.board.running[0].dispatchStatus, 'accepted')
  assert.equal(Object.hasOwn(normalized.board.running[0], 'delegationRef'), false)
  // 非法 status 丢弃而非回显
  assert.equal(Object.hasOwn(normalized.board.running[1], 'dispatchStatus'), false)
  assert.equal(normalized.board.done.items[0].dispatchStatus, 'not-submitted')
  assert.equal(Object.hasOwn(normalized.board.done.items[0], 'dispatch'), false)
  assert.equal(Object.hasOwn(normalized.board.done.items[1], 'dispatchStatus'), false)

  const exposed = JSON.stringify(normalized)
  for (const secret of ['op-secret', 'delegation:secret', 'delegation:x', '"dispatch"', 'operationKey', '"raw"']) {
    assert.equal(exposed.includes(secret), false, `规范化结果不得包含 ${secret}`)
  }

  // 列表不是数组或非法形状不崩溃
  for (const bad of [null, undefined, {}, { board: { pending: 'bad', running: null, done: null } }, { board: { done: { items: 'bad' } } }]) {
    const out = normalizeAssistantView(bad)
    assert.deepEqual(out.board.pending, [])
    assert.deepEqual(out.board.running, [])
    assert.deepEqual(out.board.done.items, [])
  }
})

test('pendingEntryMeta：带决策卡或没有派发状态的保留等你决定；没有决策卡的进度项不进此列表', () => {
  // 带 action 的条目（无论有没有 dispatchStatus）仍是等你决定
  assert.deepEqual(pendingEntryMeta({ work: { state: 'unknown', dispatchStatus: 'verifying' }, action: { id: 'a1' } }), {
    label: '等你决定',
    tone: 'warn',
  })
  // 没有派发状态的用等你决定徽标
  assert.deepEqual(pendingEntryMeta({ work: { state: 'unknown', conclusion: '派发待核对', timeline: [] }, action: null }), {
    label: '等你决定',
    tone: 'warn',
  })
  assert.deepEqual(pendingEntryMeta({ work: { state: 'unknown' }, action: null }), { label: '等你决定', tone: 'warn' })
  // 孤立决策（无 work）
  assert.deepEqual(pendingEntryMeta({ work: null, action: { id: 'a2' } }), { label: '等你决定', tone: 'warn' })
  assert.deepEqual(pendingEntryMeta({ work: null, action: null }), { label: '等你决定', tone: 'warn' })
  // 非法 dispatchStatus 回退
  assert.deepEqual(pendingEntryMeta({ work: { state: 'unknown', dispatchStatus: 'bogus' }, action: null }), {
    label: '等你决定',
    tone: 'warn',
  })
})

test('无决策卡的派发中/待核对/已受理不进入等你决定，转进行中且只计一次；没有派发状态的不变', () => {
  const v = view(
    {
      pending: [
        { id: 'w-dispatching', title: '派发中', state: 'unknown', dispatchStatus: 'dispatching', createdAt: iso(2026, 11, 20, 9, 0) },
        { id: 'w-verifying', title: '待核对', state: 'unknown', dispatchStatus: 'verifying', createdAt: iso(2026, 11, 20, 9, 1) },
        { id: 'w-accepted', title: '已受理', state: 'unknown', dispatchStatus: 'accepted', createdAt: iso(2026, 11, 20, 9, 2) },
        { id: 'w-legacy', title: '无派发状态', state: 'unknown', conclusion: '派发待核对', createdAt: iso(2026, 11, 20, 9, 3) },
      ],
      running: [{ id: 'w-running', title: '在跑', state: 'running', dispatchStatus: 'accepted', createdAt: iso(2026, 11, 20, 9, 4) }],
    },
    [],
  )
  // 无决策卡的 dispatching/verifying/accepted 不进待决策；只有没有派发状态的仍在等你决定
  const entries = pendingBoardEntries(v)
  assert.deepEqual(
    entries.map((e) => e.work.id),
    ['w-legacy'],
  )
  assert.deepEqual(
    entries.map((e) => pendingEntryMeta(e).label),
    ['等你决定'],
  )
  const running = runningBoardWorks(v)
  assert.deepEqual(
    running.map((w) => w.id),
    ['w-running', 'w-dispatching', 'w-verifying', 'w-accepted'],
  )
  assert.deepEqual(
    running.map((w) => workStateMeta(w.state, w.dispatchStatus).label),
    ['已受理', '派发中', '待核对', '已受理'],
  )
  assert.deepEqual(assistantSummaryCounts(v), { deciding: 1, running: 4, hasAny: true })

  // 同一 workId 有决策卡的 unknown 仍在等你决定，且不同时出现在进行中
  const withAction = view(
    {
      pending: [
        { id: 'w-verifying-action', title: '带恢复卡的未知', state: 'unknown', dispatchStatus: 'verifying' },
        { id: 'w-accepted-action', title: '带卡的等待', state: 'waiting', dispatchStatus: 'accepted' },
        { id: 'w-unknown-action', title: '无字段未知带卡', state: 'unknown' },
        { id: 'w-verifying-only', title: '无卡待核对', state: 'unknown', dispatchStatus: 'verifying' },
      ],
      running: [{ id: 'w-running', title: '在跑', state: 'running', dispatchStatus: 'accepted' }],
    },
    [
      { id: 'a-verify', workId: 'w-verifying-action', kind: 'recovery', title: '恢复', createdAt: 1 },
      { id: 'a-accept', workId: 'w-accepted-action', kind: 'question', title: '确认', createdAt: 2 },
      { id: 'a-unknown', workId: 'w-unknown-action', kind: 'recovery', title: '旧未知恢复', createdAt: 3 },
    ],
  )
  const actionEntries = pendingBoardEntries(withAction)
  assert.deepEqual(
    actionEntries.map((e) => [e.work.id, e.action?.id ?? null]),
    [
      ['w-verifying-action', 'a-verify'],
      ['w-accepted-action', 'a-accept'],
      ['w-unknown-action', 'a-unknown'],
    ],
  )
  for (const entry of actionEntries) assert.deepEqual(pendingEntryMeta(entry), { label: '等你决定', tone: 'warn' })
  assert.deepEqual(
    runningBoardWorks(withAction).map((w) => w.id),
    ['w-running', 'w-verifying-only'],
  )
  assert.deepEqual(assistantSummaryCounts(withAction), { deciding: 3, running: 2, hasAny: true })

  // 重复 id 只计一次；仅无决策卡的进度项时 deciding 为 0
  const duplicate = view(
    {
      pending: [
        { id: 'w-dup', title: '重复', state: 'unknown', dispatchStatus: 'verifying' },
        { id: 'w-verifying', title: '待核对', state: 'unknown', dispatchStatus: 'verifying' },
      ],
      running: [{ id: 'w-dup', title: '重复', state: 'running', dispatchStatus: 'accepted' }],
    },
    [],
  )
  assert.deepEqual(
    runningBoardWorks(duplicate).map((w) => w.id),
    ['w-dup', 'w-verifying'],
  )
  assert.deepEqual(assistantSummaryCounts(duplicate), { deciding: 0, running: 2, hasAny: true })
  assert.deepEqual(pendingBoardEntries(duplicate), [])

  // 只有 running 或只有进度项时同样不进入待决策
  const onlyRunning = view({ running: [{ id: 'w-run', title: '在跑', state: 'running', dispatchStatus: 'accepted' }] }, [])
  assert.deepEqual(pendingBoardEntries(onlyRunning), [])
  assert.deepEqual(assistantSummaryCounts(onlyRunning), { deciding: 0, running: 1, hasAny: true })
  assert.deepEqual(assistantSummaryCounts(view()), { deciding: 0, running: 0, hasAny: false })
})

test('概览：无决策卡的派发中/待核对/已受理进入进行中并保留徽标；有卡或没有派发状态的仍在等你决定', () => {
  const v = view({
    pending: [
      { id: 'w-dispatching', title: '派发中任务', state: 'unknown', dispatchStatus: 'dispatching', brief: '派', createdAt: iso(2026, 11, 20, 9, 1) },
      { id: 'w-verifying', title: '待核对任务', state: 'unknown', dispatchStatus: 'verifying', brief: '核对', createdAt: iso(2026, 11, 20, 9, 0) },
      { id: 'w-accepted-pending', title: '已受理任务', state: 'unknown', dispatchStatus: 'accepted', brief: '等', createdAt: iso(2026, 11, 20, 9, 2) },
      { id: 'w-legacy', title: '无派发状态', state: 'unknown', brief: '旧', createdAt: iso(2026, 11, 20, 9, 3) },
    ],
    running: [{ id: 'w-accepted', title: '在跑任务', state: 'running', dispatchStatus: 'accepted', brief: '跑', createdAt: iso(2026, 11, 20, 9, 5) }],
    done: {
      items: [
        {
          id: 'w-unsubmitted',
          title: '未提交任务',
          state: 'failed',
          dispatchStatus: 'not-submitted',
          conclusion: '未派发，可重新提交',
          updatedAt: iso(2026, 11, 20, 9, 30),
        },
        { id: 'w-failed', title: '普通失败', state: 'failed', conclusion: '出错', updatedAt: iso(2026, 11, 20, 9, 20) },
        { id: 'w-done', title: '完成', state: 'done', conclusion: '好', updatedAt: iso(2026, 11, 20, 9, 10) },
      ],
      page: 1,
      pages: 1,
    },
  })
  const { sections } = overviewSections({ view: v, failedWorks: v.board.done.items, now: NOW })
  const by = Object.fromEntries(sections.map((s) => [s.key, s]))
  // 等你决定只剩没有 dispatchStatus 的；有卡的 unknown 仍在此处（单测于上一用例）
  assert.deepEqual(
    by.deciding.entries.map((e) => e.work.id),
    ['w-legacy'],
  )
  assert.equal(by.deciding.count, 1)
  // 任务列表先是失败的，再是进行中的（running 与三个无决策卡的进度项，最多列 3 条），标签各写自己的状态
  assert.equal(by.tasks.count, 6)
  assert.deepEqual(
    by.tasks.items.map((t) => [t.work.id, workTag(t.work)]),
    [
      ['w-unsubmitted', { label: '未提交', tone: 'bad' }],
      ['w-failed', { label: '已失败', tone: 'bad' }],
      ['w-accepted', { label: '进行中', tone: 'run' }],
      ['w-dispatching', { label: '派发中', tone: 'run' }],
      ['w-verifying', { label: '待核对', tone: 'warn' }],
    ],
  )
  // recentFailedWorks 同样经过规范化，不暴露内部字段
  const failed = recentFailedWorks(v.board.done.items, NOW)
  assert.equal(
    failed.every((w) => !Object.hasOwn(w, 'dispatch')),
    true,
  )

  // 只有无决策卡的进度项时，不出现「等你决定」区块，总览的任务列表仍有它
  const progressOnly = view({
    pending: [{ id: 'w-verifying', title: '待核对任务', state: 'unknown', dispatchStatus: 'verifying', brief: '核对', createdAt: iso(2026, 11, 20, 9, 0) }],
    running: [],
  })
  const onlyProgress = overviewSections({ view: progressOnly, now: NOW })
  assert.equal(onlyProgress.quiet, false)
  assert.deepEqual(
    onlyProgress.sections.map((s) => s.key),
    ['tasks'],
  )
  assert.deepEqual(
    onlyProgress.sections[0].items.map((t) => t.work.id),
    ['w-verifying'],
  )
})

test('通知：普通 failed 仍为任务失败，明确的 not-submitted 标题为任务未提交', () => {
  const v = view({
    done: {
      items: [
        { id: 'w-not-submitted', title: '未提交任务', state: 'failed', dispatchStatus: 'not-submitted', conclusion: '未派发，可重新提交' },
        { id: 'w-failed', title: '执行失败任务', state: 'failed', conclusion: '执行出错' },
        { id: 'w-done', title: '完成任务', state: 'done', conclusion: '完成' },
      ],
      page: 1,
      pages: 1,
    },
  })
  const { done } = notifyCandidates(v)
  assert.deepEqual(
    done.map((d) => [d.id, d.title]),
    [
      ['w-not-submitted', '任务未提交'],
      ['w-failed', '任务失败'],
      ['w-done', '任务完成'],
    ],
  )
  assert.equal(done[0].state, 'failed')
  assert.match(done[0].body, /未派发/)
})

test('页面源码结构：任务页/概览使用公开状态映射，不引用内部元数据字段', () => {
  const read = (path) => readFileSync(join(root, path), 'utf8')
  const tasks = read('apps/web/src/features/assistant/AssistantTasks.jsx')
  const panels = read('apps/web/src/features/assistant/AssistantPanels.jsx')
  const model = read('apps/web/src/features/assistant/assistant-model.js')
  const notify = read('apps/web/src/features/assistant/assistant-notify-model.js')

  const items = read('apps/web/src/features/assistant/AssistantWorkItems.jsx')
  assert.match(items, /pendingEntryMeta\(entry\)/)
  assert.match(items, /workMeta\(work, now\)/)
  assert.match(tasks, /const running = runningBoardWorks\(view\)/)
  assert.match(tasks, /workMeta\(work, now\)/)
  assert.match(panels, /<WorkItem /)
  assert.match(panels, /<PendingItem /)
  assert.match(notify, /item\.dispatchStatus === 'not-submitted' \? '任务未提交'/)
  // 页面与模型不读取内部元数据字段
  for (const [name, src] of [
    ['AssistantTasks.jsx', tasks],
    ['AssistantPanels.jsx', panels],
    ['AssistantWorkItems.jsx', items],
  ]) {
    for (const forbidden of [/\bwork\.dispatch\b/, /\bwork\.delegationRef\b/, /\bwork\.operationKey\b/, /\bentry\.work\.dispatch\b/]) {
      assert.doesNotMatch(src, forbidden, `${name} 不得读取内部元数据`)
    }
  }
  // 模型只引用了字段名做注释/过滤，不读取原始 dispatch 对象
  assert.doesNotMatch(model, /\.dispatch\b(?!Status)/)
})
