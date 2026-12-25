// provenance: synthetic — 隔离临时 SQLite 库、真实 Ledger / Assistant 服务路径、受控 Promise 屏障与可计数端口替身。
// A06a 状态呈现：验证 publicWork / board / summary / work_read 的公开派发状态（不暴露内部键与 delegationRef）、
// 待核对项可定位、已受理与已完成区分、容量只占一次、模型失败时不把等待失败报成任务执行失败，
// 以及巡查只提示核对而不重新提交或唤醒。禁用新写入通过只读新实例的下游端口拒绝写入来模拟，不新增生产开关。
// 不连接真实宿主、生产库或网络，不使用固定 sleep。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { MeshError } from '@agent-mesh/kernel/errors'
import { Store } from '@agent-mesh/store'
import { Ledger } from '../packages/assistant/assistant/lib/ledger.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const NOW = Date.parse('2026-12-18T15:00:00Z')
const PENDING = '派发待核对：尚未确认任务是否已派发，请勿重复提交'
const IN_FLIGHT = '正在派发，请勿重复提交，可稍后查看'
const wx = { kind: 'wechat', ref: 'wx-owner', messageId: 'message1' }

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

function makeBrain(turn) {
  let turns = 0
  const brain = {
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => turns > 0,
    abortCount: 0,
    async abort() {
      brain.abortCount++
    },
    async compact() {},
    async turn(args) {
      turns++
      return turn(args)
    },
  }
  return brain
}

function workTool(tools) {
  const tool = tools.find((item) => item.name === 'work_create')
  assert.ok(tool, '用户轮工具表应包含 work_create')
  return tool
}

function ledgerFixture(t, { maxRunning = 3, send, configExtra = {} } = {}) {
  const dir = tmpRoot('mesh-test-dispatch-view-')
  const path = join(dir, 'mesh.db')
  const store = new Store(path)
  const clock = { now: NOW }
  const calls = { send: [], get: [], steps: [], steer: [], cancel: [], ack: [], input: [], approve: [] }
  const config = assistantConfig({ maxRunning, ...configExtra })
  const p = {
    ...recordPorts(store),
    stateDir: dir,
    now: () => clock.now,
    signal: new AbortController().signal,
    config,
    send: async (args, context) => {
      calls.send.push({ args, context })
      if (send) return send(args, context, { store, clock })
      return {
        delegationRef: `delegation:d${calls.send.length}`,
        conversation: `c${calls.send.length}`,
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
    get: async (ref) => {
      calls.get.push(ref)
      return { disposition: 'pending', progress: { lastActivityAt: NOW } }
    },
    steps: async (ref, count) => {
      calls.steps.push([ref, count])
      return { steps: [] }
    },
    steer: async (...args) => {
      calls.steer.push(args)
      return { ok: true }
    },
    cancel: async (ref) => {
      calls.cancel.push(ref)
      return { disposition: 'canceled' }
    },
    ack: (id) => {
      calls.ack.push(id)
    },
    input: async (...args) => {
      calls.input.push(args)
      return { disposition: 'pending' }
    },
    approve: async (...args) => {
      calls.approve.push(args)
      return { ok: true }
    },
  }
  const ledger = new Ledger(p)
  t.after(() => {
    if (!store.closed) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, path, store, clock, p, ledger, calls }
}

function assistantFixture(t, { turn, send, configExtra = {}, channel } = {}) {
  const dir = tmpRoot('mesh-test-dispatch-view-assistant-')
  const store = new Store(':memory:')
  const clock = { now: NOW }
  const calls = { send: [], get: [], steps: [], steer: [], cancel: [], ack: [], input: [], approve: [], leave: [], sent: [] }
  const errors = []
  const config = assistantConfig(configExtra)
  const brain = makeBrain(turn ?? (async () => '好的'))
  const channels = channel
    ? {
        get: (kind) =>
          kind === channel.kind
            ? {
                send: async (ref, text) => {
                  calls.sent.push({ ref, text })
                },
              }
            : undefined,
        statuses: () => [],
      }
    : undefined
  const p = {
    ...recordPorts(store),
    stateDir: dir,
    now: () => clock.now,
    signal: new AbortController().signal,
    config,
    brain,
    ...(channels ? { channels } : {}),
    leaveMessage: (message) => calls.leave.push(message),
    report: (error) => errors.push(error),
    send: async (args, context) => {
      calls.send.push({ args, context })
      if (send) return send(args, context)
      return {
        delegationRef: `delegation:d${calls.send.length}`,
        conversation: `c${calls.send.length}`,
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
    get: async (ref) => {
      calls.get.push(ref)
      return { disposition: 'pending', progress: { lastActivityAt: NOW } }
    },
    steps: async (ref, count) => {
      calls.steps.push([ref, count])
      return { steps: [] }
    },
    steer: async (...args) => {
      calls.steer.push(args)
      return { ok: true }
    },
    cancel: async (ref) => {
      calls.cancel.push(ref)
      return { disposition: 'canceled' }
    },
    ack: () => {
      calls.ack++
    },
    input: async (...args) => {
      calls.input.push(args)
      return { disposition: 'pending' }
    },
    approve: async (...args) => {
      calls.approve.push(args)
      return { ok: true }
    },
  }
  const a = new Assistant(p)
  t.after(async () => {
    await a.ready
    await a.idle()
    await a.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { a, p, store, clock, calls, errors }
}

test('在途派发：boards/summary/work_read 公开 dispatching 待核对可定位，容量只占一次，完成后显示已受理', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = ledgerFixture(t, {
    maxRunning: 1,
    send: async () => {
      entered.resolve()
      await bounded(release.promise, '释放在途 send')
      return {
        delegationRef: 'delegation:inflight',
        conversation: 'c-inflight',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
  })
  const pending = f.ledger.dispatch('在途任务', '说明', undefined, true, undefined, undefined, undefined, undefined, {
    operationKey: 'op-inflight',
  })
  await bounded(entered.promise, '等待 send 进入')
  const work = f.store.all('assistant-works')[0]
  assert.equal(work.state, 'dispatching')

  const board = f.ledger.board()
  assert.equal(board.pending.length, 1)
  assert.equal(board.running.length, 0)
  assert.equal(board.done.items.length, 0)
  const view = board.pending[0]
  assert.equal(view.id, work.id)
  assert.equal(view.state, 'unknown')
  assert.equal(view.executor, work.to)
  assert.equal(view.dispatchStatus, 'dispatching')
  assert.equal(view.conclusion, IN_FLIGHT)
  assert.match(view.conclusion, /正在派发/)
  assert.match(view.conclusion, /请勿重复提交/)
  assert.doesNotMatch(view.conclusion, /已受理|已完成/)

  const summary = f.ledger.summary()
  assert.equal(summary.pending.length, 1)
  assert.equal(summary.pending[0].id, work.id)
  assert.equal(summary.pending[0].state, 'unknown')
  assert.equal(summary.pending[0].dispatchStatus, 'dispatching')
  assert.equal(summary.pending[0].conclusion, IN_FLIGHT.slice(0, 120))

  const tools = f.ledger.tools(true, () => {})
  const read = await tools.get('work_read').run(JSON.stringify({ id: work.id, steps: 3 }))
  assert.equal(read.conclusion, IN_FLIGHT)
  assert.equal(read.dispatchStatus, 'dispatching')
  assert.deepEqual(read.steps, [])
  assert.deepEqual(f.calls.get, [])
  assert.deepEqual(f.calls.steps, [])

  // 容量不重计：在途 dispatching 已占一个名额，不能再派第二件；同操作键复用原记录且不出站。
  const refused = await f.ledger.dispatch('再派一件', '说明')
  assert.equal(refused.error, '已有 1 件在跑')
  assert.equal(f.calls.send.length, 1)
  const reused = await f.ledger.dispatch('在途任务', '说明', undefined, true, undefined, undefined, undefined, undefined, {
    operationKey: 'op-inflight',
  })
  assert.equal(reused.id, work.id)
  assert.equal(reused.dispatchStatus, 'dispatching')
  assert.equal(f.calls.send.length, 1)

  const exposed = JSON.stringify({ board, summary, read, reused })
  assert.ok(!exposed.includes('op-inflight'), '公开视图不得暴露内部操作键')
  assert.ok(!exposed.includes('delegation:'), '公开视图不得暴露 delegationRef')
  assert.ok(!exposed.includes('"dispatch"'), '公开视图不得暴露 dispatch 元数据')

  release.resolve()
  const resolved = await bounded(pending, '在途派发返回')
  assert.equal('error' in resolved, false)
  assert.equal(resolved.id, work.id)
  assert.equal(resolved.state, 'running')
  assert.equal(resolved.dispatchStatus, 'accepted')
  const after = f.ledger.board()
  assert.equal(after.pending.length, 0)
  assert.equal(after.running[0].state, 'running')
  assert.equal(after.running[0].dispatchStatus, 'accepted')
  assert.equal(f.ledger.summary().running[0].dispatchStatus, 'accepted')
})

test('待核对项：无法证明未写的发送失败保留 verifying，重启后可定位且继续占容量，不触发下游查询', async (t) => {
  const f = ledgerFixture(t, {
    maxRunning: 1,
    send: async () => {
      throw new Error('socket hang up')
    },
  })
  const result = await f.ledger.dispatch('待核对任务', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-verify',
  })
  assert.equal(result.error, PENDING)
  const work = f.store.all('assistant-works')[0]
  assert.equal(work.state, 'dispatching')
  assert.equal(work.conclusion, PENDING)

  const board = f.ledger.board()
  const view = board.pending.find((item) => item.id === work.id)
  assert.ok(view)
  assert.equal(view.state, 'unknown')
  assert.equal(view.dispatchStatus, 'verifying')
  assert.equal(view.conclusion, PENDING)
  assert.match(view.conclusion, /请勿重复提交/)
  assert.doesNotMatch(view.conclusion, /可重新提交|任务已派发/)
  assert.equal(board.running.length, 0)
  assert.equal(board.done.items.length, 0)
  const summary = f.ledger.summary()
  assert.equal(summary.pending.find((item) => item.id === work.id).dispatchStatus, 'verifying')

  const read = await f.ledger
    .tools(false, () => {})
    .get('work_read')
    .run(JSON.stringify({ id: work.id, steps: 2 }))
  assert.equal(read.conclusion, PENDING)
  assert.equal(read.dispatchStatus, 'verifying')
  assert.deepEqual(read.steps, [])
  assert.equal(read.progress, undefined)
  assert.deepEqual(f.calls.get, [])
  assert.deepEqual(f.calls.steps, [])

  assert.deepEqual(f.ledger.pendingVerification(), [view])

  // 重启后重新读取：仍为 verifying、可定位、占容量、不查询下游、不重发。
  const refused = await f.ledger.dispatch('再派一件', '说明')
  assert.equal(refused.error, '已有 1 件在跑')
  assert.equal(f.calls.send.length, 1)
  f.store.close()
  const reopened = new Store(f.path)
  const calls = { send: [], get: [], steps: [] }
  try {
    const ledger = new Ledger({
      ...recordPorts(reopened),
      stateDir: f.dir,
      now: () => NOW,
      signal: new AbortController().signal,
      config: f.p.config,
      send: async (...args) => {
        calls.send.push(args)
        throw new Error('重启后不应派发')
      },
      get: async (ref) => {
        calls.get.push(ref)
        return { disposition: 'pending' }
      },
      steps: async (...args) => {
        calls.steps.push(args)
        return { steps: [] }
      },
      steer: async () => ({ ok: true }),
      cancel: async () => ({ disposition: 'canceled' }),
      ack: () => {},
      input: async () => ({ disposition: 'pending' }),
      approve: async () => ({ ok: true }),
    })
    const after = ledger.board().pending.find((item) => item.id === work.id)
    assert.ok(after)
    assert.equal(after.state, 'unknown')
    assert.equal(after.dispatchStatus, 'verifying')
    assert.equal(after.conclusion, PENDING)
    assert.equal(ledger.summary().pending.find((item) => item.id === work.id).dispatchStatus, 'verifying')
    const readAfter = await ledger
      .tools(false, () => {})
      .get('work_read')
      .run(JSON.stringify({ id: work.id, steps: 1 }))
    assert.equal(readAfter.conclusion, PENDING)
    assert.equal(readAfter.dispatchStatus, 'verifying')
    assert.deepEqual(readAfter.steps, [])
    assert.deepEqual(calls.get, [])
    assert.deepEqual(calls.steps, [])
    await ledger.check(true)
    assert.equal(calls.send.length, 0, '重启对账不得重派')
    const kept = reopened.get('assistant-works', work.id)
    assert.equal(kept.state, 'dispatching')
    assert.deepEqual(kept.dispatch, work.dispatch)
    const later = new Ledger({
      ...recordPorts(reopened),
      now: () => NOW,
      signal: new AbortController().signal,
      config: { ...f.p.config, maxRunning: 1 },
      send: async () => {
        throw new Error('重启后不应派发')
      },
      get: async () => ({}),
      steps: async () => ({ steps: [] }),
      steer: async () => ({}),
      cancel: async () => ({}),
      ack: () => {},
      input: async () => ({}),
      approve: async () => ({}),
    })
    const refusedAgain = await later.dispatch('重启后再派', '说明')
    assert.equal(refusedAgain.error, '已有 1 件在跑')
    assert.equal(calls.send.length, 0)
  } finally {
    reopened.close()
  }
})

test('已受理与已完成区分，只有对账确认未写的失败标为 not-submitted 并允许重新提交', async (t) => {
  const f = ledgerFixture(t)
  const accepted = await f.ledger.dispatch('已受理任务', '说明')
  assert.equal(accepted.state, 'running')
  assert.equal(accepted.dispatchStatus, 'accepted')
  assert.equal(f.ledger.board().running.find((item) => item.id === accepted.id).dispatchStatus, 'accepted')
  assert.equal(f.ledger.summary().running.find((item) => item.id === accepted.id).dispatchStatus, 'accepted')

  const readAccepted = await f.ledger
    .tools(true, () => {})
    .get('work_read')
    .run(JSON.stringify({ id: accepted.id }))
  assert.equal(readAccepted.dispatchStatus, 'accepted')

  f.ledger.finish(f.ledger.work(accepted.id), 'done', '结论：已完成')
  const doneView = f.ledger.board().done.items.find((item) => item.id === accepted.id)
  assert.equal(doneView.state, 'done')
  assert.equal(Object.hasOwn(doneView, 'dispatchStatus'), false)
  assert.equal(f.ledger.summary().recentDone.find((item) => item.id === accepted.id).dispatchStatus, undefined)
  const readDone = await f.ledger
    .tools(true, () => {})
    .get('work_read')
    .run(JSON.stringify({ id: accepted.id }))
  assert.equal(Object.hasOwn(readDone, 'dispatchStatus'), false)
  assert.equal(readDone.conclusion, '结论：已完成')

  // 普通失败不是未派发，不得提示可重新提交。
  const ordinary = await f.ledger.dispatch('普通失败任务', '说明')
  f.ledger.finish(f.ledger.work(ordinary.id), 'failed', '执行出错')
  const ordinaryView = f.ledger.board().done.items.find((item) => item.id === ordinary.id)
  assert.equal(ordinaryView.state, 'failed')
  assert.equal(Object.hasOwn(ordinaryView, 'dispatchStatus'), false)
  const readOrdinary = await f.ledger
    .tools(true, () => {})
    .get('work_read')
    .run(JSON.stringify({ id: ordinary.id }))
  assert.equal(readOrdinary.conclusion, '执行出错')
  assert.equal(Object.hasOwn(readOrdinary, 'dispatchStatus'), false)

  // 对账确认未写：释放名额并标 not-submitted，仅此状态可重新提交。
  const failing = ledgerFixture(t, {
    maxRunning: 1,
    send: async () => {
      throw new Error('socket hang up')
    },
  })
  await failing.ledger.dispatch('对账未写任务', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-reconcile',
  })
  const pendingWork = failing.store.all('assistant-works')[0]
  failing.p.lookup = async () => ({ status: 'absent' })
  await failing.ledger.check(true)
  const failedWork = failing.store.get('assistant-works', pendingWork.id)
  assert.equal(failedWork.state, 'failed')
  assert.equal(failedWork.reconcile, 'unwritten')
  assert.equal(failedWork.conclusion, '未派发，可重新提交')
  const failedView = failing.ledger.board().done.items.find((item) => item.id === pendingWork.id)
  assert.equal(failedView.state, 'failed')
  assert.equal(failedView.conclusion, '未派发，可重新提交')
  assert.equal(failedView.dispatchStatus, 'not-submitted')
  assert.equal(failing.ledger.summary().recentDone.find((item) => item.id === pendingWork.id).dispatchStatus, 'not-submitted')
  const readFailed = await failing.ledger
    .tools(false, () => {})
    .get('work_read')
    .run(JSON.stringify({ id: pendingWork.id, steps: 1 }))
  assert.equal(readFailed.conclusion, '未派发，可重新提交')
  assert.equal(readFailed.dispatchStatus, 'not-submitted')
  assert.deepEqual(readFailed.steps, [])
  assert.deepEqual(failing.calls.get, [])
  assert.deepEqual(failing.calls.steps, [])
  failing.p.send = async () => ({
    delegationRef: 'delegation:retry',
    conversation: 'c-retry',
    target: { nodeId: 'test', agentId: 'one' },
    progress: { lastActivityAt: NOW },
    disposition: 'pending',
  })
  const retried = await failing.ledger.dispatch('重新提交任务', '说明')
  assert.equal('error' in retried, false)
  assert.equal(retried.state, 'running')
  assert.equal(retried.dispatchStatus, 'accepted')
})

test('模型失败不把已派发报成任务失败：已受理、待核对与明确未派发分别回复，无派发保留原文案', async (t) => {
  // 已找到委派引用后模型失败：告诉用户已派发，不写未处理留言。
  const accepted = assistantFixture(t, {
    channel: wx,
    turn: async ({ tools }) => {
      const out = await workTool(tools).run(
        { title: '已派发任务', brief: '说明' },
        { toolCallId: 'accepted-1', signal: new AbortController().signal, conclude() {} },
      )
      assert.ok(out.id)
      throw new Error('模型超时')
    },
  })
  await accepted.a.run({ id: 'u-accepted', input: '请派活', origin: 'user', channel: wx })
  const acceptedTurn = accepted.a.history().turns.at(-1)
  assert.equal(acceptedTurn.failed, true)
  assert.equal(acceptedTurn.reply, '任务已派发，可继续查看进度。')
  assert.equal(accepted.calls.leave.length, 0)
  assert.equal(accepted.calls.sent.at(-1).text, '任务已派发，可继续查看进度。')
  const acceptedWork = accepted.store.all('assistant-works')[0]
  assert.equal(acceptedWork.state, 'running', '任务本身不因模型超时而标记失败')
  assert.equal(accepted.a.ledger.board().running[0].dispatchStatus, 'accepted')

  // 无法证明未提交后模型失败：提示待核对与请勿重复提交，给出任务编号定位，不诱导重提。
  const verifying = assistantFixture(t, {
    channel: wx,
    send: async () => {
      throw new Error('socket hang up')
    },
    turn: async ({ tools }) => {
      const out = await workTool(tools).run(
        { title: '待核对任务', brief: '说明' },
        { toolCallId: 'verify-1', signal: new AbortController().signal, conclude() {} },
      )
      assert.equal(out.error, PENDING)
      throw new Error('模型超时')
    },
  })
  await verifying.a.run({ id: 'u-verify', input: '请派活', origin: 'user', channel: wx })
  const verifyTurn = verifying.a.history().turns.at(-1)
  assert.equal(verifyTurn.failed, true)
  const verifyWork = verifying.store.all('assistant-works')[0]
  assert.equal(verifyWork.state, 'dispatching')
  assert.match(verifyTurn.reply, /派发结果待核对/)
  assert.match(verifyTurn.reply, /请勿重复提交/)
  assert.ok(verifyTurn.reply.includes(verifyWork.id), '回复应提供可查任务编号')
  assert.doesNotMatch(verifyTurn.reply, /可重新提交|已派发|本轮处理失败|暂时不可用/)
  assert.equal(verifying.calls.leave.length, 0)
  assert.equal(verifying.calls.sent.at(-1).text, verifyTurn.reply)
  assert.equal(verifying.a.ledger.board().pending[0].dispatchStatus, 'verifying')

  // 可证未写（占位已删除）：明确告知未派发，允许重新提交。
  const unwritten = assistantFixture(t, {
    send: async () => {
      throw new MeshError(-32602, 'to: invalid string')
    },
    turn: async ({ tools }) => {
      const out = await workTool(tools).run(
        { title: '未派发任务', brief: '说明' },
        { toolCallId: 'unwritten-1', signal: new AbortController().signal, conclude() {} },
      )
      assert.equal(out.error, 'to: invalid string')
      throw new Error('模型超时')
    },
  })
  await unwritten.a.run({ id: 'u-unwritten', input: '请派活', origin: 'user' })
  const unwrittenTurn = unwritten.a.history().turns.at(-1)
  assert.equal(unwrittenTurn.failed, true)
  assert.equal(unwrittenTurn.reply, '任务未派发，可重新提交。')
  assert.equal(unwritten.store.all('assistant-works').length, 0)
  assert.equal(unwritten.store.all('assistant-actions').length, 0)
  assert.equal(unwritten.calls.send.length, 1)

  // 本轮没有派发动作：保留既有固定失败文案与留言行为。
  const plainChannel = assistantFixture(t, {
    channel: wx,
    turn: async () => {
      throw new Error('模型超时')
    },
  })
  await plainChannel.a.run({ id: 'u-plain-channel', input: '你好', origin: 'user', channel: wx })
  const plainChannelTurn = plainChannel.a.history().turns.at(-1)
  assert.equal(plainChannelTurn.reply, '本轮处理失败，消息已保存。请查看任务状态，系统不会自动重放操作。')
  assert.equal(plainChannel.calls.leave.length, 1)
  assert.equal(plainChannel.calls.leave[0].text, '你好')
  assert.equal(plainChannel.calls.sent.at(-1).text, plainChannelTurn.reply)

  const plainConsole = assistantFixture(t, {
    turn: async () => {
      throw new Error('模型超时')
    },
  })
  await plainConsole.a.run({ id: 'u-plain-console', input: '你好', origin: 'user' })
  assert.equal(plainConsole.a.history().turns.at(-1).reply, '助理暂时不可用，请先查看任务进展。')
  assert.equal(plainConsole.calls.leave.length, 0)
})

test('模型在派发仍等待下游时失败：不挂起、不丢派发结果，回复待核对并在完成后转为已受理', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let pendingTool
  const f = assistantFixture(t, {
    channel: wx,
    configExtra: { maxRunning: 1 },
    send: async () => {
      entered.resolve()
      await bounded(release.promise, '释放派发中的 send')
      return {
        delegationRef: 'delegation:late-bind',
        conversation: 'c-late',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
    turn: async ({ tools }) => {
      pendingTool = workTool(tools).run(
        { title: '在途派发任务', brief: '说明' },
        { toolCallId: 'inflight-brain-fail', signal: new AbortController().signal, conclude() {} },
      )
      await bounded(entered.promise, '等待 send 进入')
      throw new Error('模型超时')
    },
  })
  await bounded(f.a.run({ id: 'u-inflight-fail', input: '请派活', origin: 'user', channel: wx }), '等待失败轮次收束')
  const turn = f.a.history().turns.at(-1)
  assert.equal(turn.failed, true)
  const work = f.store.all('assistant-works')[0]
  assert.equal(work.state, 'dispatching')
  assert.match(turn.reply, /任务正在派发/)
  assert.match(turn.reply, /请勿重复提交/)
  assert.ok(turn.reply.includes(work.id))
  assert.doesNotMatch(turn.reply, /可重新提交|已派发|暂时不可用|本轮处理失败/)
  assert.equal(f.calls.leave.length, 0)
  assert.equal(f.calls.sent.at(-1).text, turn.reply)
  assert.equal(f.a.ledger.board().pending[0].dispatchStatus, 'dispatching')
  assert.equal(f.calls.send.length, 1)
  const refused = await f.a.ledger.dispatch('第二件', '说明')
  assert.equal(refused.error, '已有 1 件在跑')
  assert.equal(f.calls.send.length, 1)

  release.resolve()
  const resolved = await bounded(pendingTool, '工具调用收束')
  assert.equal(resolved.id, work.id)
  const after = f.store.get('assistant-works', work.id)
  assert.equal(after.state, 'running', '派发完成后不因模型失败改状态')
  assert.equal(f.a.ledger.board().running[0].dispatchStatus, 'accepted')
  assert.equal(f.a.ledger.board().pending.length, 0)
  assert.equal(f.calls.send.length, 1)
})

test('多件派发结果：任一待核对优先提示待核对，否则已受理优先于未派发', async (t) => {
  // 一件已受理、一件待核对：优先提示待核对（附待核对任务编号）。
  const mixed = assistantFixture(t, {
    turn: async ({ tools }) => {
      const tool = workTool(tools)
      const first = await tool.run({ title: '第一件', brief: '说明一' }, { toolCallId: 'multi-1', signal: new AbortController().signal, conclude() {} })
      assert.ok(first.id)
      const second = await tool.run({ title: '第二件', brief: '说明二' }, { toolCallId: 'multi-2', signal: new AbortController().signal, conclude() {} })
      assert.equal(second.error, PENDING)
      throw new Error('模型超时')
    },
    send: async (args, context) => {
      if (args.text.includes('说明二')) throw new Error('socket hang up')
      return {
        delegationRef: 'delegation:first',
        conversation: 'c-first',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
  })
  await mixed.a.run({ id: 'u-mixed', input: '派两件', origin: 'user' })
  const mixedWorks = mixed.store.all('assistant-works')
  const verifyingWork = mixedWorks.find((item) => item.title === '第二件')
  const mixedReply = mixed.a.history().turns.at(-1).reply
  assert.match(mixedReply, /派发结果待核对/)
  assert.match(mixedReply, /请勿重复提交/)
  assert.ok(mixedReply.includes(verifyingWork.id))
  assert.doesNotMatch(mixedReply, /已派发|可重新提交/)

  // 一件已受理、一件可证未写：回复已派发，不误报未派发。
  const partial = assistantFixture(t, {
    send: async (args) => {
      if (args.text.includes('说明二')) throw new MeshError(-32602, 'to: invalid string')
      return {
        delegationRef: 'delegation:only',
        conversation: 'c-only',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
    turn: async ({ tools }) => {
      const tool = workTool(tools)
      const first = await tool.run({ title: '成功件', brief: '说明一' }, { toolCallId: 'partial-1', signal: new AbortController().signal, conclude() {} })
      assert.ok(first.id)
      const second = await tool.run({ title: '未写件', brief: '说明二' }, { toolCallId: 'partial-2', signal: new AbortController().signal, conclude() {} })
      assert.equal(second.error, 'to: invalid string')
      throw new Error('模型超时')
    },
  })
  await partial.a.run({ id: 'u-partial', input: '派两件', origin: 'user' })
  assert.equal(partial.a.history().turns.at(-1).reply, '任务已派发，可继续查看进度。')
  assert.equal(partial.store.all('assistant-works').length, 1)
  assert.equal(partial.store.all('assistant-works')[0].title, '成功件')
})

test('巡查只列待核对项并提示禁止重新提交，不唤醒、不计提醒、不调用写端口', async (t) => {
  const dir = tmpRoot('mesh-test-dispatch-view-patrol-')
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-19T09:00:00+08:00') }
  const seen = []
  const notified = []
  const diagnostics = []
  const errors = []
  const calls = { send: [], get: [], steps: [], steer: [], cancel: [], ack: [], input: [], approve: [] }
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant
  const brain = createScriptedBrain(async (messages, tools) => {
    seen.push({ messages: structuredClone(messages), names: tools.map((item) => item.function.name) })
    return { content: '有一件任务结果待核对，请稍后查看。', toolCalls: [] }
  })
  const p = {
    ...recordPorts(store),
    stateDir: dir,
    config,
    signal: new AbortController().signal,
    now: () => clock.now,
    report: (error) => {
      if (error?.message === '巡查微信推送失败，回落飞书') diagnostics.push(error)
      else errors.push(error)
    },
    speak: async (args) => (notified.push(args), { feishu: 'sent' }),
    brain,
    send: async (args, context) => {
      calls.send.push({ args, context })
      throw new Error('socket hang up')
    },
    get: async (ref) => {
      calls.get.push(ref)
      return { disposition: 'pending', progress: { lastActivityAt: clock.now } }
    },
    steps: async (...args) => {
      calls.steps.push(args)
      return { steps: [] }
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
    },
    input: async (...args) => {
      calls.input.push(args)
      return { disposition: 'pending' }
    },
    approve: async (...args) => {
      calls.approve.push(args)
      return { ok: true }
    },
  }
  const a = new Assistant(p)
  t.after(async () => {
    await a.ready
    await a.idle()
    await a.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
    assert.deepEqual(errors, [])
  })

  const result = await a.ledger.dispatch('巡检待核对', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-patrol-verify',
  })
  assert.equal(result.error, PENDING)
  const work = store.all('assistant-works')[0]
  assert.equal(work.state, 'dispatching')
  assert.equal(calls.send.length, 1)

  await a.tick()
  await a.idle()

  assert.equal(calls.send.length, 1, '巡查不得重新派发')
  for (const key of ['get', 'steps', 'steer', 'cancel', 'input', 'approve']) {
    assert.equal(calls[key].length, 0, `巡查不得调用 ${key}`)
  }
  assert.equal(calls.ack.length, 0)
  const state = a.patrol.state()
  assert.equal(state.runs.length, 1)
  assert.equal(state.runs[0].trigger, 'slot')
  assert.equal(state.runs[0].items, 1)
  assert.deepEqual(state.reminders, {})
  assert.equal(seen.length, 1)
  const prompt = seen[0].messages.at(-1).content
  assert.ok(prompt.includes(`[待核对] 巡检待核对（${work.id}）`))
  assert.ok(prompt.includes(PENDING))
  assert.match(prompt, /不要重新提交/)
  assert.match(prompt, /work_propose/)
  assert.match(prompt, /不要唤醒或停止/)
  assert.match(prompt, /work_read/)
  assert.ok(seen[0].names.includes('work_propose'), '巡查工具表仍保留 work_propose，只靠提示约束')
  assert.equal(notified.length, 1)

  const after = store.get('assistant-works', work.id)
  assert.equal(after.state, 'dispatching')
  assert.equal(after.wakeCount, 0)
  assert.equal(Object.hasOwn(after, 'stalledAt'), false)
  assert.equal(a.ledger.actions().length, 0)
  assert.equal(store.all('assistant-works').length, 1)
  assert.equal(a.ledger.board().pending[0].dispatchStatus, 'verifying')
})

test('禁用新写入后仍可读取在途项，既有 waiting 卡片仍可经 input 回答恢复 running', async (t) => {
  const dir = tmpRoot('mesh-test-dispatch-view-readonly-')
  const path = join(dir, 'mesh.db')
  let store = new Store(path)
  const clock = { now: NOW }
  const config = assistantConfig({ maxRunning: 3 })
  const counters = () => ({ send: [], get: [], steps: [], steer: [], cancel: [], ack: [], input: [], approve: [] })

  const baseCounters = counters()
  const basePorts = {
    ...recordPorts(store),
    stateDir: dir,
    now: () => clock.now,
    signal: new AbortController().signal,
    config,
    send: async (args, context) => {
      baseCounters.send.push({ args, context })
      return {
        delegationRef: `delegation:d${baseCounters.send.length}`,
        conversation: `c${baseCounters.send.length}`,
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
    get: async (ref) => {
      baseCounters.get.push(ref)
      return { disposition: 'pending', progress: { lastActivityAt: NOW } }
    },
    steps: async (...args) => {
      baseCounters.steps.push(args)
      return { steps: [] }
    },
    steer: async (...args) => {
      baseCounters.steer.push(args)
      return { ok: true }
    },
    cancel: async (...args) => {
      baseCounters.cancel.push(args)
      return { disposition: 'canceled' }
    },
    ack: () => {
      baseCounters.ack++
    },
    input: async (...args) => {
      baseCounters.input.push(args)
      return { disposition: 'pending' }
    },
    approve: async (...args) => {
      baseCounters.approve.push(args)
      return { ok: true }
    },
  }
  const first = new Ledger(basePorts)
  const running = await first.dispatch('在跑任务', '说明')
  const waiting = await first.dispatch('等待答复任务', '说明')
  const stamp = '2026-12-18T01:00:00Z'
  first.wait(
    first.work(waiting.id),
    { disposition: 'input-required', taskState: 'TASK_STATE_INPUT_REQUIRED', text: '补充' },
    { id: 'task-waiting', status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: stamp } },
  )
  const waitingCard = first.actions().find((action) => action.workId === waiting.id)
  assert.ok(waitingCard, '应生成等待答复卡片')
  const dispatching = {
    id: 'pending-readonly',
    title: '待核对任务',
    brief: '说明',
    origin: 'user',
    state: 'dispatching',
    createdAt: NOW,
    updatedAt: NOW,
    to: 'test/one',
    timeline: [],
    wakeCount: 0,
    events: [],
    dispatch: {
      key: 'op-readonly',
      operation: 'work_create',
      target: 'test/one',
      at: NOW,
      scope: 'assistant',
    },
  }
  store.put('assistant-works', dispatching.id, dispatching)
  store.close()

  const reopened = new Store(path)
  const readCounters = counters()
  const disabled = (name) => {
    throw new Error(`${name} 已禁用`)
  }
  const readLedger = new Ledger({
    ...recordPorts(reopened),
    stateDir: dir,
    now: () => clock.now,
    signal: new AbortController().signal,
    config,
    send: async (...args) => {
      readCounters.send.push(args)
      disabled('send')
    },
    get: async (...args) => {
      readCounters.get.push(args)
      disabled('get')
    },
    steps: async (...args) => {
      readCounters.steps.push(args)
      disabled('steps')
    },
    steer: async (...args) => {
      readCounters.steer.push(args)
      disabled('steer')
    },
    cancel: async (...args) => {
      readCounters.cancel.push(args)
      disabled('cancel')
    },
    ack: (id) => {
      readCounters.ack.push(id)
    },
    input: async (...args) => {
      readCounters.input.push(args)
      return { disposition: 'pending' }
    },
    approve: async (...args) => {
      readCounters.approve.push(args)
      disabled('approve')
    },
  })
  try {
    const before = structuredClone(reopened.get('assistant-works', dispatching.id))
    const board = readLedger.board()
    const pendingView = board.pending.find((item) => item.id === dispatching.id)
    assert.ok(pendingView, '禁用新写入后仍应读取在途待核对项')
    assert.equal(pendingView.state, 'unknown')
    assert.equal(pendingView.dispatchStatus, 'verifying')
    assert.equal(pendingView.conclusion, PENDING)
    const waitingView = board.pending.find((item) => item.id === waiting.id)
    assert.equal(waitingView.state, 'waiting')
    assert.equal(waitingView.dispatchStatus, 'accepted')
    assert.equal(board.running.find((item) => item.id === running.id).dispatchStatus, 'accepted')
    const summary = readLedger.summary()
    assert.equal(summary.pending.find((item) => item.id === dispatching.id).dispatchStatus, 'verifying')
    assert.equal(summary.running.find((item) => item.id === running.id).dispatchStatus, 'accepted')

    const tools = readLedger.tools(true, () => {})
    const read = await tools.get('work_read').run(JSON.stringify({ id: dispatching.id, steps: 2 }))
    assert.equal(read.conclusion, PENDING)
    assert.equal(read.dispatchStatus, 'verifying')
    assert.deepEqual(read.steps, [])
    const readRunning = await tools.get('work_read').run(JSON.stringify({ id: running.id, steps: 1 }))
    assert.equal(readRunning.dispatchStatus, 'accepted')
    assert.equal(readRunning.steps.length, 0)
    assert.deepEqual(readLedger.pendingVerification(), [pendingView])
    assert.deepEqual(readCounters.get, [['delegation:d1']], '仅对合法引用的在跑任务查询 get')
    for (const key of ['send', 'steer', 'cancel', 'approve']) {
      assert.equal(readCounters[key].length, 0, `读取在途项不得调用 ${key}`)
    }
    assert.equal(readCounters.input.length, 0)

    // 既有 waiting 卡片仍可回答：经 input 转发（不是 send/steer/approve），恢复 running。
    const getsBeforeAnswer = readCounters.get.length
    const answer = await readLedger.answer(waitingCard.id, { question: '补充说明' })
    assert.deepEqual(answer, { ok: true })
    assert.equal(readCounters.input.length, 1)
    assert.equal(readCounters.input[0][0], reopened.get('assistant-works', waiting.id).delegationRef)
    assert.match(readCounters.input[0][1], /补充说明/)
    assert.equal(readCounters.get.length, getsBeforeAnswer, '回答卡片不得调用 get')
    for (const key of ['send', 'steer', 'cancel', 'approve']) {
      assert.equal(readCounters[key].length, 0, `回答卡片不得调用 ${key}`)
    }
    const resumed = readLedger.work(waiting.id)
    assert.equal(resumed.state, 'running')
    assert.equal(readLedger.board().running.find((item) => item.id === waiting.id).dispatchStatus, 'accepted')
    assert.equal(
      readLedger.board().pending.some((item) => item.id === waiting.id),
      false,
    )
    // 在途待核对记录保持原样可读。
    assert.deepEqual(reopened.get('assistant-works', dispatching.id), before)
    assert.equal(readLedger.board().pending.find((item) => item.id === dispatching.id).dispatchStatus, 'verifying')
    assert.equal(readCounters.ack.length, 0)
  } finally {
    reopened.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
