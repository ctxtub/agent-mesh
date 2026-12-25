// provenance: synthetic — 真实 Ledger、真实 Inbox 与隔离临时 SQLite 库，端口为可计数替身；
// 覆盖回执及任务状态映射：F06 未知推进到终态一次、终态后乱序回执不倒退、重复 inbox
// 回执只消费一次、已答审批/提问旧回执不重建卡不重放、续派后旧委派迟到回执不影响新委派、
// F11 审批消费后重启 check(true) 不重放且保留查证入口；check(true) 等待期间并发 inbox 回执
// 不被过时快照覆盖。不连接真实宿主、生产库或网络，不使用固定 sleep。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { S } from '@agent-mesh/kernel/a2a'
import { digest } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import { Ledger } from '../packages/assistant/assistant/lib/ledger.js'
import { Inbox } from '../packages/collab/delegation/lib/inbox.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const NOW = Date.parse('2026-12-18T15:00:00Z')
const SCOPE_ID = 'assistant'

function bounded(promise, label, timeoutMs = 4000) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`屏障等待超时：${label}`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function assistantConfig(extra = {}) {
  return validateAutomation(
    { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), patrol: { enabled: false }, ...extra } },
    { role: 'primary' },
  ).assistant
}

function taskOf(id, state, timestamp, { text, approval, questions } = {}) {
  const metadata = approval ? { approval } : questions ? { mesh: { questions } } : undefined
  return {
    id,
    status: { state, timestamp, ...(text ? { message: { parts: [{ text }] } } : {}) },
    ...(metadata ? { metadata } : {}),
    ...(state === S.COMPLETED && text ? { artifacts: [{ parts: [{ text }] }] } : {}),
  }
}

function fixture(t) {
  const dir = tmpRoot('mesh-test-receipt-order-')
  const store = new Store(join(dir, 'mesh.db'))
  const inbox = new Inbox(store)
  const clock = { now: NOW }
  const sendSeq = { n: 0 }
  const state = {
    send: undefined,
    get: () => ({ disposition: 'pending', progress: { lastActivityAt: NOW } }),
    steps: async () => ({ steps: [] }),
    approve: async () => ({ ok: true }),
    input: async () => ({ disposition: 'pending' }),
  }
  const build = () => {
    const calls = { send: [], get: [], steps: [], ack: [], steer: [], cancel: [], input: [], approve: [] }
    const p = {
      ...recordPorts(store),
      config: assistantConfig({ maxRunning: 5, executor: 'test/one' }),
      now: () => clock.now,
      scope: SCOPE_ID,
      signal: new AbortController().signal,
      send: async (args, context) => {
        calls.send.push({ args, context })
        sendSeq.n++
        const next = {
          delegationRef: `delegation:d${sendSeq.n}`,
          conversation: args.conversation ?? `conv-${sendSeq.n}`,
          target: { nodeId: 'test', agentId: 'one' },
          progress: { lastActivityAt: clock.now },
          disposition: 'pending',
        }
        return state.send ? await state.send(next, args, context) : next
      },
      get: async (ref) => {
        calls.get.push(ref)
        return await state.get(ref)
      },
      steps: async (ref, count) => {
        calls.steps.push([ref, count])
        return await state.steps(ref, count)
      },
      steer: async (...args) => {
        calls.steer.push(args)
        return { ok: true }
      },
      cancel: async (...args) => {
        calls.cancel.push(args)
        return { disposition: 'canceled' }
      },
      ack: (id) => {
        calls.ack.push(id)
        inbox.ack({ id: SCOPE_ID }, id)
      },
      input: async (...args) => {
        calls.input.push(args)
        return await state.input(...args)
      },
      approve: async (...args) => {
        calls.approve.push(args)
        return await state.approve(...args)
      },
    }
    const ledger = new Ledger(p)
    return { ledger, calls, p }
  }
  const initial = build()
  const deliver = (delegationId, task, phase = 'settled') => {
    const record = { id: delegationId, scope: SCOPE_ID, deliveryMode: 'manual-inbox', phase, task, notify: true }
    store.put('delegations', delegationId, record)
    inbox.deliverResult(record)
  }
  const deliverObservationError = (delegationId, task, error = 'GetTask failed') => {
    const record = { id: delegationId, scope: SCOPE_ID, deliveryMode: 'manual-inbox', task, notify: true }
    store.put('delegations', delegationId, record)
    inbox.deliverObservationError(record, error)
  }
  t.after(() => {
    if (!store.closed) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    store,
    inbox,
    clock,
    state,
    ledger: initial.ledger,
    calls: initial.calls,
    p: initial.p,
    deliver,
    deliverObservationError,
    restart: build,
  }
}

function counts(f) {
  return { send: f.calls.send.length, get: f.calls.get.length, steps: f.calls.steps.length, ack: f.calls.ack.length }
}

test('F06 回执丢失或 uncertain 得 unknown，迟到 completed 两次只推进到 done 一次', async (t) => {
  const f = fixture(t)
  // 回执丢失且查询失败：check(true) 将 running 标为 unknown 并建恢复卡。
  const w1 = await f.ledger.dispatch('回执丢失', '说明')
  assert.equal(f.ledger.work(w1.id).state, 'running')
  f.state.get = async () => {
    throw new Error('GetTask unavailable')
  }
  await f.ledger.check(true)
  const unknown = f.ledger.work(w1.id)
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.events.length, 1, '首次 unknown 产生一条回流事件')
  assert.equal(unknown.timeline.length, 2, '已交办 + 未知共两条时间线')
  assert.equal(f.ledger.actions().length, 1, 'unknown 建恢复卡')
  assert.equal(f.ledger.actions()[0].kind, 'recovery')

  // 迟到 completed 回执两次：unknown → done 只推进一次。
  const completed = taskOf('native-late', S.COMPLETED, '2026-12-18T15:01:00Z', { text: '结论：迟到完成' })
  f.deliver('d1', completed)
  f.ledger.inbox()
  const done = f.ledger.work(w1.id)
  assert.equal(done.state, 'done')
  assert.equal(done.conclusion, '结论：迟到完成')
  assert.equal(done.events.length, 2, '完成只追加一条回流事件')
  assert.equal(done.timeline.length, 3, '完成只追加一条时间线')
  assert.match(done.timeline.at(-1).text, /迟到完成/)
  assert.equal(f.ledger.actions().length, 0, '恢复卡已退役，不再待答')
  const recoveryId = digest([w1.id, 'delegation:d1', 'recovery'])
  const recovery = f.store.get('assistant-actions', recoveryId)
  assert.ok(recovery, '恢复卡保留在库中可查')
  assert.ok(recovery.answeredAt != null)
  assert.equal(recovery.failure, '任务状态已变化')

  // 同一内容不同回执编号再次到达：已终态，不再写时间线/回流事件/结论。
  const template = f.store.all('inbox').find((r) => r.delegationId === 'd1' && r.taskState === S.COMPLETED)
  assert.ok(template)
  f.store.put('inbox', 'dup-completed', { ...template, id: 'dup-completed', status: 'unread', created: NOW + 10 })
  const before = structuredClone(f.ledger.work(w1.id))
  f.ledger.inbox()
  const after = f.ledger.work(w1.id)
  assert.equal(after.state, 'done')
  assert.deepEqual(after.events, before.events)
  assert.deepEqual(after.timeline, before.timeline)
  assert.equal(after.conclusion, before.conclusion)

  // uncertain / observationError 回执把 running 变 unknown，随后迟到 completed 两次同样只推进一次。
  const w2 = await f.ledger.dispatch('观察异常', '说明')
  f.deliverObservationError('d2', taskOf('native-2', S.WORKING, '2026-12-18T15:00:10Z'))
  f.ledger.inbox()
  const unknown2 = f.ledger.work(w2.id)
  assert.equal(unknown2.state, 'unknown')
  assert.equal(unknown2.events.length, 1)
  assert.equal(unknown2.timeline.length, 2)
  assert.equal(f.ledger.actions().filter((a) => a.kind === 'recovery' && a.workId === w2.id).length, 1)
  const lateCompleted = taskOf('native-2', S.COMPLETED, '2026-12-18T15:02:00Z', { text: '结论：核对完成' })
  f.deliver('d2', lateCompleted)
  f.ledger.inbox()
  const done2 = f.ledger.work(w2.id)
  assert.equal(done2.state, 'done')
  assert.equal(done2.events.length, 2)
  assert.equal(done2.timeline.length, 3)
  // 第二次到达（同 id 重投 / 同内容新 id）不再推进。
  const template2 = f.store.all('inbox').find((r) => r.delegationId === 'd2' && r.taskState === S.COMPLETED)
  f.store.put('inbox', template2.id, { ...template2, status: 'unread' })
  f.store.put('inbox', 'dup-completed-2', { ...template2, id: 'dup-completed-2', status: 'unread', created: NOW + 20 })
  const before2 = structuredClone(f.ledger.work(w2.id))
  f.ledger.inbox()
  const after2 = f.ledger.work(w2.id)
  assert.equal(after2.state, 'done')
  assert.deepEqual(after2.events, before2.events)
  assert.deepEqual(after2.timeline, before2.timeline)
  // 回执处理路径不调用任何工具写操作。
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.cancel.length, 0)
})

test('终态单调：done/failed/canceled 后乱序回执（含 unknown/uncertain 与旧 taskState）不倒退', async (t) => {
  const cases = [
    ['done', S.COMPLETED, '结论：已完成'],
    ['failed', S.FAILED, '结论：执行失败'],
    ['canceled', S.CANCELED, '结论：已取消'],
  ]
  for (const [expected, terminalState, text] of cases) {
    const f = fixture(t)
    const created = await f.ledger.dispatch(`终态-${expected}`, '说明')
    const delegationRef = f.ledger.work(created.id).delegationRef
    const delegationId = delegationRef.slice('delegation:'.length)
    const first = taskOf('native-term', terminalState, '2026-12-18T15:01:00Z', { text })
    f.deliver(delegationId, first)
    f.ledger.inbox()
    const settled = f.ledger.work(created.id)
    assert.equal(settled.state, expected)
    const snapshot = structuredClone(settled)
    const beforeCounts = counts(f)

    // 1. 观察失败回执：不改为 unknown。
    f.deliverObservationError(delegationId, taskOf('native-term', terminalState, '2026-12-18T15:02:00Z'))
    f.ledger.inbox()
    assert.equal(f.ledger.work(created.id).state, expected)

    // 2. uncertain 回执（任务时间更新）：不改为 unknown。
    f.deliver(delegationId, taskOf('native-other', S.WORKING, '2026-12-18T15:03:00Z', { text: '观察暂不可用' }), 'uncertain')
    f.ledger.inbox()
    assert.equal(f.ledger.work(created.id).state, expected)

    // 3. 终态后不同终态 / 提示 / 更旧 taskState 的回执：均不倒退、不改结论与 taskId。
    const outOfOrder = [
      [taskOf('native-term', S.FAILED, '2026-12-18T15:04:00Z', { text: '结论：迟到失败' }), 'settled'],
      [taskOf('native-term', S.CANCELED, '2026-12-18T15:05:00Z', { text: '结论：迟到取消' }), 'settled'],
      [taskOf('native-term', S.INPUT_REQUIRED, '2026-12-18T15:00:30Z', { text: '请补充信息' }), 'input-paused'],
      [taskOf('native-term', S.AUTH_REQUIRED, '2026-12-18T15:00:20Z', { text: '请审批', approval: { id: 'late-approval', message: '请审批' } }), 'auth-paused'],
      [taskOf('native-term', S.WORKING, '2026-12-18T15:00:10Z', { text: '旧进度' }), 'watching'],
    ]
    for (const [task, phase] of outOfOrder) {
      // phase 'watching' 不会被 deliverResult 写回执，直接构造 inbox 未读记录模拟迟到快照。
      if (phase === 'watching') {
        f.store.put('delegations', delegationId, { id: delegationId, scope: SCOPE_ID, deliveryMode: 'manual-inbox', phase, task })
        f.store.put('inbox', `late-${task.status.timestamp}`, {
          id: `late-${task.status.timestamp}`,
          delegationId,
          scope: SCOPE_ID,
          target: 'test/one',
          taskState: S.WORKING,
          text: '旧进度',
          status: 'unread',
          created: NOW + 50,
          deliveryMode: 'manual-inbox',
        })
      } else f.deliver(delegationId, task, phase)
      f.ledger.inbox()
      const current = f.ledger.work(created.id)
      assert.equal(current.state, expected, `${expected} 不得被乱序回执改写`)
      assert.equal(current.conclusion, snapshot.conclusion, `${expected} 结论不得被改写`)
      assert.equal(current.taskId, snapshot.taskId, `${expected} taskId 不得被改写`)
      assert.deepEqual(current.events, snapshot.events, `${expected} 回流事件不得重复出现`)
      assert.deepEqual(current.timeline, snapshot.timeline, `${expected} 时间线不得追加`)
      assert.equal(f.ledger.actions().length, 0, `${expected} 不得补建恢复或审批卡`)
    }

    // 直接调用 finish/observe（旧快照、旧委派引用、旧 taskId）也不得改写终态。
    const current = f.ledger.work(created.id)
    f.ledger.finish(current, 'unknown', '旧快照未知')
    f.ledger.observe(current, {
      delegationRef,
      disposition: 'failed',
      task: taskOf('stale-task-id', S.FAILED, '2026-12-18T15:09:00Z', { text: '结论：迟到失败' }),
    })
    f.ledger.receipt(current, { disposition: 'uncertain', text: '旧快照不确定' }, taskOf('stale-task-id', S.WORKING, '2026-12-18T15:09:00Z'))
    const unchanged = f.ledger.work(created.id)
    assert.equal(unchanged.state, expected)
    assert.deepEqual(unchanged.events, snapshot.events)
    assert.deepEqual(unchanged.timeline, snapshot.timeline)
    assert.equal(unchanged.taskId, snapshot.taskId)
    assert.equal(unchanged.conclusion, snapshot.conclusion)
    assert.equal(f.calls.send.length, 1, '终态后回执不得重发')
    assert.equal(f.calls.steer.length, 0)
    assert.equal(f.calls.input.length, 0)
    assert.equal(f.calls.approve.length, 0)
    assert.equal(f.calls.cancel.length, 0)
    assert.ok(f.calls.ack.length > beforeCounts.ack, '乱序回执被确认消费')
  }
})

test('重复 inbox 回执（同 id 重投与同内容异 id）只消费一次，不重复卡片/时间线/事件', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.dispatch('重复回执', '说明')
  const delegationId = f.ledger.work(created.id).delegationRef.slice('delegation:'.length)
  const waitingTask = taskOf('native-dup', S.INPUT_REQUIRED, '2026-12-18T15:01:00Z', {
    text: '请补充信息',
    questions: [{ id: 'q', kind: 'text', prompt: '请补充信息' }],
  })
  f.deliver(delegationId, waitingTask, 'input-paused')
  f.ledger.inbox()
  const waiting = f.ledger.work(created.id)
  assert.equal(waiting.state, 'waiting')
  assert.equal(waiting.events.length, 0)
  assert.equal(waiting.timeline.length, 2)
  const cardId = waiting.pendingId
  assert.ok(cardId)
  assert.equal(f.ledger.actions().length, 1)
  const firstAcks = f.calls.ack.length

  // 同 id 回执重新置为未读；同内容不同 id 再写一条未读。两条都应只确认，不重建卡、不改状态。
  const receipt = f.store.all('inbox').find((r) => r.delegationId === delegationId && r.taskState === S.INPUT_REQUIRED)
  assert.ok(receipt)
  f.store.put('inbox', receipt.id, { ...receipt, status: 'unread' })
  f.store.put('inbox', 'dup-waiting', { ...receipt, id: 'dup-waiting', status: 'unread', created: NOW + 5 })
  f.ledger.inbox()
  const stillWaiting = f.ledger.work(created.id)
  assert.equal(stillWaiting.state, 'waiting')
  assert.equal(stillWaiting.pendingId, cardId)
  assert.equal(stillWaiting.timeline.length, 2)
  assert.equal(stillWaiting.events.length, 0)
  assert.equal(f.ledger.actions().length, 1, '不得建第二张卡')
  assert.equal(f.calls.ack.length, firstAcks + 2, '每条未读回执各确认一次')
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)

  // 终态回执重复：同 id 重投与同内容异 id 均不追加事件/时间线，不重复回执消费。
  await f.ledger.answer(cardId, { q: '测试答案' })
  assert.equal(f.calls.input.length, 1)
  assert.equal(f.ledger.work(created.id).state, 'running')
  const completed = taskOf('native-dup', S.COMPLETED, '2026-12-18T15:02:00Z', { text: '结论：完成' })
  f.deliver(delegationId, completed)
  f.ledger.inbox()
  const done = f.ledger.work(created.id)
  assert.equal(done.state, 'done')
  assert.equal(done.events.length, 1)
  assert.equal(done.timeline.length, 4, '已交办、等待、用户答复、结论各一条')
  const doneReceipt = f.store.all('inbox').find((r) => r.delegationId === delegationId && r.taskState === S.COMPLETED)
  f.store.put('inbox', doneReceipt.id, { ...doneReceipt, status: 'unread' })
  f.store.put('inbox', 'dup-done', { ...doneReceipt, id: 'dup-done', status: 'unread', created: NOW + 30 })
  f.ledger.inbox()
  const stillDone = f.ledger.work(created.id)
  assert.equal(stillDone.state, 'done')
  assert.deepEqual(stillDone.events, done.events)
  assert.deepEqual(stillDone.timeline, done.timeline)
  assert.equal(f.calls.input.length, 1, '不得重放答复')
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.cancel.length, 0)
  assert.equal(f.calls.send.length, 1, '重复回执不得重发任务')
})

test('已答审批/提问旧回执不重建卡、不重放答复、不把 Work 拉回 waiting', async (t) => {
  // 审批（auth-required）：已答后再收到同一卡键及更旧的 auth-required 回执。
  const f = fixture(t)
  const created = await f.ledger.dispatch('审批任务', '说明')
  const delegationId = 'd1'
  const approval = { id: 'appr-1', message: '允许执行？' }
  const authTask = taskOf('native-auth', S.AUTH_REQUIRED, '2026-12-18T15:01:00Z', { text: '允许执行？', approval })
  f.deliver(delegationId, authTask, 'auth-paused')
  f.ledger.inbox()
  assert.equal(f.ledger.work(created.id).state, 'waiting')
  const [card] = f.ledger.actions()
  assert.equal(card.kind, 'approval')
  assert.equal(card.id, digest(['delegation:d1', '2026-12-18T15:01:00Z']))
  assert.equal(f.calls.approve.length, 0)
  await f.ledger.answer(card.id, { approval: { approve: true } })
  assert.equal(f.calls.approve.length, 1)
  assert.deepEqual(f.calls.approve[0], ['delegation:d1', 'appr-1', 'approve'])
  assert.equal(f.ledger.work(created.id).state, 'running')
  assert.equal(f.ledger.work(created.id).pendingId, undefined)
  assert.equal(f.ledger.actions().length, 0)
  const afterAnswer = structuredClone(f.ledger.work(created.id))
  const storedCard = f.store.get('assistant-actions', card.id)
  assert.equal(storedCard.answeredBy, 'user')
  assert.deepEqual(storedCard.answers, { approval: { approve: true } })

  // 同一卡键旧回执再次到达（同 id 置未读 + 同内容异 id）。
  const authReceipt = f.store.all('inbox').find((r) => r.delegationId === delegationId && r.taskState === S.AUTH_REQUIRED)
  f.store.put('inbox', authReceipt.id, { ...authReceipt, status: 'unread' })
  f.store.put('inbox', 'old-auth-dup', { ...authReceipt, id: 'old-auth-dup', status: 'unread', created: NOW + 5 })
  f.ledger.inbox()
  assert.equal(f.ledger.work(created.id).state, 'running', '不得被拉回 waiting')
  assert.equal(f.ledger.actions().length, 0, '不得重建卡')
  assert.equal(f.calls.approve.length, 1, '不得重放答复')
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.cancel.length, 0)
  assert.deepEqual(f.ledger.work(created.id).timeline, afterAnswer.timeline)
  assert.deepEqual(f.ledger.work(created.id).events, afterAnswer.events)

  // 更旧的 auth-required 时间戳回执：也不能新建卡或把 Work 拉回 waiting。
  const olderAuth = taskOf('native-auth', S.AUTH_REQUIRED, '2026-12-18T15:00:30Z', {
    text: '旧审批',
    approval: { id: 'appr-old', message: '旧审批' },
  })
  f.deliver(delegationId, olderAuth, 'auth-paused')
  f.ledger.inbox()
  assert.equal(f.ledger.work(created.id).state, 'running')
  assert.equal(f.ledger.actions().length, 0)
  assert.equal(f.calls.approve.length, 1)
  assert.equal(f.store.get('assistant-actions', digest(['delegation:d1', '2026-12-18T15:00:30Z'])), undefined)

  // observe 直接回传同一旧审批任务同样不重建卡、不重放。
  f.ledger.observe(f.ledger.work(created.id), { disposition: 'auth-required', task: authTask })
  assert.equal(f.ledger.work(created.id).state, 'running')
  assert.equal(f.ledger.actions().length, 0)
  assert.equal(f.calls.approve.length, 1)
  assert.deepEqual(f.ledger.work(created.id).timeline, afterAnswer.timeline)

  // 提问（input-required）：已答后再收到旧回执同样不重建卡、不重放 task.input。
  const g = fixture(t)
  const questionWork = await g.ledger.dispatch('提问任务', '说明')
  const inputTask = taskOf('native-input', S.INPUT_REQUIRED, '2026-12-18T15:01:00Z', {
    text: '请选择',
    questions: [{ id: 'which', kind: 'text', prompt: '请选择' }],
  })
  g.deliver('d1', inputTask, 'input-paused')
  g.ledger.inbox()
  assert.equal(g.ledger.work(questionWork.id).state, 'waiting')
  const [questionCard] = g.ledger.actions()
  assert.equal(questionCard.kind, 'question')
  await g.ledger.answer(questionCard.id, { which: '甲' })
  assert.equal(g.calls.input.length, 1)
  assert.equal(g.ledger.work(questionWork.id).state, 'running')
  const afterQuestion = structuredClone(g.ledger.work(questionWork.id))
  const inputReceipt = g.store.all('inbox').find((r) => r.delegationId === 'd1' && r.taskState === S.INPUT_REQUIRED)
  g.store.put('inbox', inputReceipt.id, { ...inputReceipt, status: 'unread' })
  g.store.put('inbox', 'old-input-dup', { ...inputReceipt, id: 'old-input-dup', status: 'unread', created: NOW + 5 })
  g.ledger.inbox()
  g.deliver(
    'd1',
    taskOf('native-input', S.INPUT_REQUIRED, '2026-12-18T15:00:00Z', {
      text: '旧提问',
      questions: [{ id: 'which', kind: 'text', prompt: '旧提问' }],
    }),
    'input-paused',
  )
  g.ledger.inbox()
  assert.equal(g.ledger.work(questionWork.id).state, 'running')
  assert.equal(g.ledger.actions().length, 0)
  assert.equal(g.calls.input.length, 1, '不得重放 task.input')
  assert.equal(g.calls.approve.length, 0)
  assert.equal(g.calls.steer.length, 0)
  assert.equal(g.calls.cancel.length, 0)
  assert.equal(g.calls.send.length, 1, '旧回执不得重派任务')
  assert.deepEqual(g.ledger.work(questionWork.id).timeline, afterQuestion.timeline)
  assert.deepEqual(g.ledger.work(questionWork.id).events, afterQuestion.events)
})

test('续派后旧委派迟到回执不影响新委派状态，只推进当前委派', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.dispatch('两轮任务', '第一轮说明')
  assert.equal(f.calls.send.length, 1)
  const oldRef = f.ledger.work(created.id).delegationRef
  assert.equal(oldRef, 'delegation:d1')
  const oldDelegationId = 'd1'
  // 第一轮完成。
  f.deliver(oldDelegationId, taskOf('native-old', S.COMPLETED, '2026-12-18T15:01:00Z', { text: '结论：第一轮完成' }))
  f.ledger.inbox()
  assert.equal(f.ledger.work(created.id).state, 'done')
  // 续派到新委派 d2。
  const previous = f.ledger.work(created.id)
  const staleSnapshot = structuredClone(previous)
  const continued = await f.ledger.dispatch(previous.title, '继续补充', previous, true)
  assert.equal('error' in continued, false)
  assert.equal(continued.id, created.id)
  assert.equal(f.calls.send.length, 2)
  const current = f.ledger.work(created.id)
  assert.equal(current.state, 'running')
  assert.equal(current.delegationRef, 'delegation:d2')
  const snapshot = structuredClone(current)
  assert.ok(snapshot.timeline.some((item) => item.text === '续派：继续补充'))

  // 旧委派 d1 的迟到失败/完成/不确定回执：不改写当前 d2 状态、结论、任务号、时间线、回流事件。
  const lateOld = [
    taskOf('native-old', S.FAILED, '2026-12-18T15:03:00Z', { text: '结论：旧委派迟到失败' }),
    taskOf('native-old', S.CANCELED, '2026-12-18T15:04:00Z', { text: '结论：旧委派迟到取消' }),
    taskOf('native-old', S.WORKING, '2026-12-18T15:05:00Z', { text: '旧委派迟到不确定' }),
  ]
  f.deliver(oldDelegationId, lateOld[0])
  f.deliver(oldDelegationId, lateOld[1])
  f.deliver(oldDelegationId, lateOld[2], 'uncertain')
  f.deliverObservationError(oldDelegationId, lateOld[0])
  const ackBefore = f.calls.ack.length
  f.ledger.inbox()
  const afterOld = f.ledger.work(created.id)
  assert.equal(afterOld.state, 'running', '旧委派回执不得改写新委派状态')
  assert.equal(afterOld.delegationRef, 'delegation:d2')
  assert.equal(afterOld.taskId, snapshot.taskId)
  assert.equal(afterOld.conclusion, snapshot.conclusion)
  assert.deepEqual(afterOld.timeline, snapshot.timeline, '旧委派回执不改写当前时间线')
  assert.deepEqual(afterOld.events, snapshot.events)
  assert.ok(f.calls.ack.length > ackBefore, '旧委派未匹配回执被确认，避免反复扫描')
  assert.equal(f.calls.send.length, 2, '旧委派回执不得触发重发')
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.cancel.length, 0)

  // 持有续派前旧 Work 快照直接调用 observe：旧 delegationRef 不能覆盖当前同 id 记录。
  f.ledger.observe(staleSnapshot, {
    delegationRef: oldRef,
    disposition: 'failed',
    task: taskOf('native-old', S.FAILED, '2026-12-18T15:06:00Z', { text: '结论：旧快照失败' }),
  })
  // 用当前 Work 对象配旧委派引用同样不生效。
  f.ledger.observe(f.ledger.work(created.id), {
    delegationRef: oldRef,
    disposition: 'completed',
    task: taskOf('native-old', S.COMPLETED, '2026-12-18T15:06:00Z', { text: '结论：旧引用完成' }),
  })
  const stillCurrent = f.ledger.work(created.id)
  assert.equal(stillCurrent.state, 'running')
  assert.equal(stillCurrent.delegationRef, 'delegation:d2')
  assert.deepEqual(stillCurrent.timeline, snapshot.timeline)
  assert.deepEqual(stillCurrent.events, snapshot.events)

  // 当前委派 d2 的迟到完成回执正常推进新状态。
  f.deliver('d2', taskOf('native-new', S.COMPLETED, '2026-12-18T15:07:00Z', { text: '结论：新委派完成' }))
  f.ledger.inbox()
  const final = f.ledger.work(created.id)
  assert.equal(final.state, 'done')
  assert.equal(final.conclusion, '结论：新委派完成')
  assert.equal(final.events.length, snapshot.events.length + 1)
  assert.equal(final.timeline.length, snapshot.timeline.length + 1)
  assert.equal(f.calls.send.length, 2)
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.cancel.length, 0)
})

test('F11 审批消费后重启 check(true) 不重放，Work 与已答卡保持可定位', async (t) => {
  // 情形一：答复已落库消费，转发未确认送达时进程退出。
  const f = fixture(t)
  const created = await f.ledger.dispatch('审批后退出', '说明')
  const delegationId = 'd1'
  const approval = { id: 'appr-f11', message: '允许发布？' }
  const timestamp = '2026-12-18T15:01:00Z'
  const authTask = taskOf('native-f11', S.AUTH_REQUIRED, timestamp, { text: '允许发布？', approval })
  f.deliver(delegationId, authTask, 'auth-paused')
  f.ledger.inbox()
  assert.equal(f.ledger.work(created.id).state, 'waiting')
  const [card] = f.ledger.actions()
  const key = digest(['delegation:d1', timestamp])
  assert.equal(card.id, key)

  const gate = Promise.withResolvers()
  f.state.approve = async () => {
    await gate.promise
    return { ok: true }
  }
  const answering = f.ledger.answer(card.id, { approval: { approve: false } })
  // 先落库消费（同步段已完成）：卡片已答，Work 仍 waiting 但已清除 pendingId。
  const persisted = f.store.get('assistant-actions', key)
  assert.equal(persisted.answeredBy, 'user')
  assert.deepEqual(persisted.answers, { approval: { approve: false } })
  assert.ok(persisted.answeredAt != null)
  assert.equal(f.ledger.work(created.id).state, 'waiting')
  assert.equal(f.ledger.work(created.id).pendingId, undefined)
  assert.equal(f.calls.approve.length, 1, '原进程发起过一次转发')

  try {
    // 同库重建 Ledger 模拟重启；宿主仍报告同一 auth-required 时间戳。
    f.state.get = async () => ({ disposition: 'auth-required', task: authTask })
    const r = f.restart()
    await r.ledger.check(true)
    assert.equal(r.calls.send.length, 0, '重启不得 send')
    assert.equal(r.calls.steer.length, 0)
    assert.equal(r.calls.cancel.length, 0)
    assert.equal(r.calls.input.length, 0)
    assert.equal(r.calls.approve.length, 0, '重启不得重放审批答复')
    const after = r.ledger.work(created.id)
    assert.equal(after.state, 'failed', '上次答复未确认送达不自动重试')
    assert.equal(after.conclusion, '上次答复未确认送达，未自动重试')
    assert.equal(after.pendingId, undefined)
    // Work 与已答卡都可定位。
    assert.equal(
      r.ledger.board().done.items.some((w) => w.id === created.id),
      true,
    )
    assert.equal(r.ledger.actions().length, 0, '已答卡不再作为待答卡出现')
    const stored = r.ledger.p.store.get('assistant-actions', key)
    assert.ok(stored, '已答卡保留在库中')
    assert.equal(stored.answeredBy, 'user')
    assert.deepEqual(stored.answers, { approval: { approve: false } })
    assert.equal(stored.answeredAt, persisted.answeredAt, '重启不改写已答记录')
    // 再次 check(true) 幂等，不重复append时间线/事件。
    const settled = structuredClone(after)
    await r.ledger.check(true)
    assert.equal(r.ledger.work(created.id).state, 'failed')
    assert.deepEqual(r.ledger.work(created.id).timeline, settled.timeline)
    assert.deepEqual(r.ledger.work(created.id).events, settled.events)
    assert.equal(r.calls.approve.length, 0)
    assert.equal(r.calls.send.length, 0)
  } finally {
    gate.resolve()
    await bounded(answering, 'F11 原答复收尾').catch(() => {})
  }
  // 原进程恢复后看到重启已判定 failed，不得再改写。
  assert.equal(f.ledger.work(created.id).state, 'failed')
  assert.equal(f.calls.approve.length, 1)
  assert.equal(f.store.get('assistant-actions', key).answeredBy, 'user')

  // 情形二：审批已消费且转发完成，重启后宿主仍返回同一 auth-required 旧回执。
  const g = fixture(t)
  const second = await g.ledger.dispatch('审批成功后重启', '说明')
  const task2 = taskOf('native-f11-2', S.AUTH_REQUIRED, '2026-12-18T15:01:00Z', {
    text: '允许重启？',
    approval: { id: 'appr-f11-2', message: '允许重启？' },
  })
  g.deliver('d1', task2, 'auth-paused')
  g.ledger.inbox()
  const [card2] = g.ledger.actions()
  await g.ledger.answer(card2.id, { approval: { approve: true } })
  assert.equal(g.calls.approve.length, 1)
  assert.equal(g.ledger.work(second.id).state, 'running')
  const cardBefore = structuredClone(g.store.get('assistant-actions', card2.id))
  g.state.get = async () => ({ disposition: 'auth-required', task: task2 })
  const r2 = g.restart()
  await r2.ledger.check(true)
  assert.equal(r2.calls.send.length, 0)
  assert.equal(r2.calls.steer.length, 0)
  assert.equal(r2.calls.cancel.length, 0)
  assert.equal(r2.calls.input.length, 0)
  assert.equal(r2.calls.approve.length, 0, '重启不得重放已答审批')
  const after2 = r2.ledger.work(second.id)
  assert.equal(after2.state, 'running', '同一已答卡键旧回执不得把 Work 拉回 waiting')
  assert.equal(after2.pendingId, undefined)
  assert.equal(r2.ledger.actions().length, 0, '不得重建审批卡')
  assert.equal(
    r2.ledger.board().running.some((w) => w.id === second.id),
    true,
    'Work 仍可定位',
  )
  const storedCard = r2.ledger.p.store.get('assistant-actions', card2.id)
  assert.ok(storedCard, '已答卡保留可查')
  assert.equal(storedCard.answeredBy, 'user')
  assert.deepEqual(storedCard.answers, cardBefore.answers)
  assert.equal(storedCard.answeredAt, cardBefore.answeredAt)
  // 后续真实完成仍可推进。
  g.deliver('d1', taskOf('native-f11-2', S.COMPLETED, '2026-12-18T15:02:00Z', { text: '结论：重启完成' }))
  r2.ledger.inbox()
  assert.equal(r2.ledger.work(second.id).state, 'done')
  assert.equal(r2.ledger.work(second.id).conclusion, '结论：重启完成')
})

test('check(true) 等待查询/转录期间并发 inbox 回执不被过时快照覆盖', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.dispatch('并发行', '说明')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.state.get = async () => ({ disposition: 'pending', progress: { lastActivityAt: NOW } })
  f.state.steps = async () => {
    entered.resolve()
    await release.promise
    return { steps: [{ ts: NOW }] }
  }
  const checking = f.ledger.check(true)
  await bounded(entered.promise, 'check 进入 steps 等待')
  // 在 check 等待转录期间，迟到完成回执到达并被 inbox 消费。
  f.deliver('d1', taskOf('native-race', S.COMPLETED, '2026-12-18T15:02:00Z', { text: '结论：并发完成' }))
  f.ledger.inbox()
  const done = f.ledger.work(created.id)
  assert.equal(done.state, 'done')
  const snapshot = structuredClone(done)
  release.resolve()
  await bounded(checking, 'check 收尾')
  const after = f.ledger.work(created.id)
  assert.equal(after.state, 'done', 'check 不得用旧 running 快照覆盖终态')
  assert.equal(after.conclusion, '结论：并发完成')
  assert.deepEqual(after.timeline, snapshot.timeline)
  assert.deepEqual(after.events, snapshot.events)
  assert.equal(f.calls.send.length, 1)
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.cancel.length, 0)
})

test('重启对账绑定待派 Work 前不提前确认未匹配回执，绑定后回执推进原 Work', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.dispatch('待核对任务', '说明')
  const storeWork = f.store.get('assistant-works', created.id)
  const delegationId = 'd1'
  f.store.put('assistant-works', created.id, {
    ...storeWork,
    state: 'dispatching',
    delegationRef: '',
    conversation: '',
    timeline: [],
    updatedAt: NOW,
    dispatch: { key: 'op-rebind', operation: 'work_create', target: 'test/one', at: NOW, scope: SCOPE_ID },
  })
  f.store.put('delegation-operations', digest([SCOPE_ID, 'op-rebind']), {
    delegationId,
    snapshot: 'synthetic',
    created: NOW,
  })
  const completed = taskOf('native-rebind', S.COMPLETED, '2026-12-18T15:01:00Z', { text: '结论：找回并完成' })
  f.store.put('delegations', delegationId, { id: delegationId, scope: SCOPE_ID, deliveryMode: 'manual-inbox', phase: 'settled', task: completed, notify: true })
  f.inbox.deliverResult({ id: delegationId, scope: SCOPE_ID, deliveryMode: 'manual-inbox', phase: 'settled', task: completed, notify: true })
  const restarted = f.restart()
  restarted.ledger.p.lookup = () => ({
    status: 'found',
    envelope: {
      delegationRef: `delegation:${delegationId}`,
      conversation: 'conv-rebound',
      target: { nodeId: 'test', agentId: 'one' },
      task: completed,
      disposition: 'pending',
      progress: { lastActivityAt: NOW },
    },
  })
  // 待派项存在时，inbox 不确认未匹配回执，保留给重启对账绑定后的 Work。
  restarted.ledger.inbox()
  const saved = f.store.get('inbox', f.store.all('inbox')[0].id)
  assert.equal(saved.status, 'unread', '待派绑定前未匹配回执不得提前确认')
  assert.equal(restarted.ledger.work(created.id).state, 'dispatching')
  // check(true) 绑定原委派后，下一次 inbox 用保留的回执把原 Work 推进到 done。
  await restarted.ledger.check(true)
  const bound = restarted.ledger.work(created.id)
  assert.equal(bound.state, 'running')
  assert.equal(bound.delegationRef, `delegation:${delegationId}`)
  restarted.ledger.inbox()
  const done = restarted.ledger.work(created.id)
  assert.equal(done.state, 'done')
  assert.equal(done.conclusion, '结论：找回并完成')
  assert.equal(restarted.calls.send.length, 0, '对账与回执不调用 send')
  assert.equal(restarted.calls.steer.length, 0)
  assert.equal(restarted.calls.input.length, 0)
  assert.equal(restarted.calls.approve.length, 0)
  assert.equal(restarted.calls.cancel.length, 0)
})

test('续派 send 期间新委派迟到回执不得被提前确认，放行后推进 Work 并确认一次', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.dispatch('续派在途', '第一轮')
  assert.equal(f.ledger.work(created.id).delegationRef, 'delegation:d1')
  f.deliver('d1', taskOf('native-r1', S.COMPLETED, '2026-12-18T15:01:00Z', { text: '结论：第一轮完成' }))
  f.ledger.inbox()
  assert.equal(f.ledger.work(created.id).state, 'done')
  const previous = f.ledger.work(created.id)
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  f.state.send = async (next) => {
    entered.resolve()
    await gate.promise
    return next
  }
  const continuing = f.ledger.dispatch(previous.title, '继续补充', previous, true)
  await bounded(entered.promise, '续派进入 send')
  // 续派意图已落库，仍挂旧 delegationRef d1；此时新委派 d2 的回执先到。
  const inflightWork = f.ledger.work(created.id)
  assert.equal(inflightWork.state, 'dispatching')
  assert.equal(inflightWork.dispatch.operation, 'work_continue')
  assert.equal(inflightWork.delegationRef, 'delegation:d1')
  const newCompleted = taskOf('native-r2', S.COMPLETED, '2026-12-18T15:02:00Z', { text: '结论：第二轮完成' })
  f.store.put('delegations', 'd2', { id: 'd2', scope: SCOPE_ID, deliveryMode: 'manual-inbox', phase: 'settled', task: newCompleted, notify: true })
  f.inbox.deliverResult({ id: 'd2', scope: SCOPE_ID, deliveryMode: 'manual-inbox', phase: 'settled', task: newCompleted, notify: true })
  const d2Receipt = f.store.all('inbox').find((r) => r.delegationId === 'd2' && r.taskState === S.COMPLETED)
  assert.ok(d2Receipt)
  assert.equal(f.calls.ack.includes(d2Receipt.id), false)
  f.ledger.inbox()
  assert.equal(f.store.get('inbox', d2Receipt.id).status, 'unread', '在途发送期间未匹配回执必须保留未读')
  assert.equal(f.calls.ack.includes(d2Receipt.id), false, '不得提前确认在途新委派回执')
  assert.equal(f.ledger.work(created.id).state, 'dispatching')
  assert.equal(f.ledger.work(created.id).delegationRef, 'delegation:d1')
  // 放行 send：Work 绑定 d2，下一次 inbox 消费保留的回执并推进到 done。
  gate.resolve()
  const continued = await bounded(continuing, '续派返回')
  assert.equal('error' in continued, false)
  assert.equal(f.ledger.work(created.id).state, 'running')
  assert.equal(f.ledger.work(created.id).delegationRef, 'delegation:d2')
  f.ledger.inbox()
  const done = f.ledger.work(created.id)
  assert.equal(done.state, 'done')
  assert.equal(done.conclusion, '结论：第二轮完成')
  assert.equal(f.store.get('inbox', d2Receipt.id).status, 'acknowledged')
  assert.equal(f.calls.ack.filter((id) => id === d2Receipt.id).length, 1, '回执只确认一次')
  assert.equal(f.calls.send.length, 2)
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.cancel.length, 0)
  // 再次 inbox 幂等：已确认，不重复处理。
  const snapshot = structuredClone(f.ledger.work(created.id))
  f.ledger.inbox()
  assert.deepEqual(f.ledger.work(created.id).timeline, snapshot.timeline)
  assert.deepEqual(f.ledger.work(created.id).events, snapshot.events)
  assert.equal(f.calls.ack.filter((id) => id === d2Receipt.id).length, 1)
})

test('真正无主的旧委派回执在无在途发送时仍被确认，不反复扫描', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.dispatch('旧委派无主', '第一轮')
  assert.equal(f.ledger.work(created.id).delegationRef, 'delegation:d1')
  // 续派到 d2，使 d1 成为旧委派；无在途发送。
  f.state.send = async (next) => next
  const previous = f.ledger.work(created.id)
  await f.ledger.dispatch(previous.title, '继续补充', previous, true)
  assert.equal(f.ledger.work(created.id).delegationRef, 'delegation:d2')
  // 无主旧委派 d1 的迟到回执；此时没有 dispatching 待派项、也没有在途发送。
  const orphanCompleted = taskOf('native-orphan', S.COMPLETED, '2026-12-18T15:03:00Z', { text: '结论：无主回执' })
  f.deliver('d1', orphanCompleted)
  const orphanReceipt = f.store.all('inbox').find((r) => r.delegationId === 'd1' && r.taskState === S.COMPLETED)
  assert.ok(orphanReceipt)
  assert.equal(f.store.get('inbox', orphanReceipt.id).status, 'unread')
  f.ledger.inbox()
  assert.equal(f.store.get('inbox', orphanReceipt.id).status, 'acknowledged', '无在途发送时无主旧回执应被确认')
  assert.equal(f.calls.ack.filter((id) => id === orphanReceipt.id).length, 1)
  // 当前委派 d2 状态不受无主回执影响。
  const current = f.ledger.work(created.id)
  assert.equal(current.state, 'running')
  assert.equal(current.delegationRef, 'delegation:d2')
  assert.equal(f.calls.send.length, 2)
  assert.equal(f.calls.steer.length, 0)
  assert.equal(f.calls.input.length, 0)
  assert.equal(f.calls.approve.length, 0)
  assert.equal(f.calls.cancel.length, 0)
  // 再次 inbox 不重复确认。
  f.ledger.inbox()
  assert.equal(f.calls.ack.filter((id) => id === orphanReceipt.id).length, 1)
})
