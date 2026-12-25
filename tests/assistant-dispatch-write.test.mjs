// provenance: synthetic — 隔离临时 SQLite 库、合成在线目标、可计数 send 替身与受控 Promise 屏障，
// 经真实 Ledger / Assistant 服务路径验证新建派发与续派的预留、取消、失败分类与内部操作键；
// 不连接真实宿主、生产库或网络，不使用固定 sleep。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { digest } from '@agent-mesh/kernel/crypto'
import { MeshError } from '@agent-mesh/kernel/errors'
import { Store } from '@agent-mesh/store'
import { Ledger } from '../packages/assistant/assistant/lib/ledger.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const NOW = Date.parse('2026-12-18T15:00:00Z')
const PENDING = '派发待核对：尚未确认任务是否已派发，请勿重复提交'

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

function makePorts(store, config, calls, { send, agents, signal } = {}) {
  return {
    ...recordPorts(store),
    config,
    now: () => NOW,
    signal: signal ?? new AbortController().signal,
    ...(agents
      ? {
          agents: async (...args) => {
            calls.agents++
            return agents(...args)
          },
        }
      : {}),
    send: async (args, context) => {
      calls.send.push({ args, context })
      return send
        ? send(args, context, store)
        : {
            delegationRef: `delegation:new-${calls.send.length}`,
            conversation: 'c-new',
            target: { nodeId: 'test', agentId: 'one' },
            progress: { lastActivityAt: NOW },
            disposition: 'pending',
          }
    },
    get: async () => {
      calls.get++
      return { disposition: 'pending', progress: { lastActivityAt: NOW } }
    },
    steps: async () => {
      calls.steps++
      return { steps: [] }
    },
    ack: () => {
      calls.ack++
    },
    steer: async () => {
      calls.steer++
      return { ok: true }
    },
    cancel: async () => {
      calls.cancel++
      return { disposition: 'canceled' }
    },
  }
}

function emptyCalls() {
  return { send: [], agents: 0, get: 0, steps: 0, ack: 0, steer: 0, cancel: 0 }
}

function fixture(t, { maxRunning = 3, executor = 'auto', send, agents } = {}) {
  const dir = tmpRoot('mesh-test-dispatch-write-')
  const path = join(dir, 'mesh.db')
  const store = new Store(path)
  const controller = new AbortController()
  const calls = emptyCalls()
  const config = assistantConfig({ maxRunning, ...(executor === 'auto' ? {} : { executor }) })
  const p = makePorts(store, config, calls, { send, agents, signal: controller.signal })
  const ledger = new Ledger(p)
  t.after(() => {
    if (!store.closed) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, path, store, p, ledger, calls, controller, config }
}

function activeCount(store) {
  return store.all('assistant-works').filter((w) => w.state === 'running' || w.state === 'dispatching').length
}

test('F09 双点名并发：屏障后仅一件派发成功，另一件明确报告容量已满且台账只占一位', async (t) => {
  const entered = [Promise.withResolvers(), Promise.withResolvers()]
  const release = Promise.withResolvers()
  let agentsCalls = 0
  const f = fixture(t, {
    maxRunning: 1,
    agents: async () => {
      const index = agentsCalls++
      entered[index].resolve()
      await bounded(release.promise, '双点名屏障')
      return [{ id: 'test/one', node: 'test', host: 'one', online: true }]
    },
  })
  const first = f.ledger.dispatch('任务甲', '说明甲', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-named-a',
  })
  const second = f.ledger.dispatch('任务乙', '说明乙', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-named-b',
  })
  await bounded(entered[0].promise, '第一次目标查询开始')
  await bounded(entered[1].promise, '第二次目标查询开始')
  assert.equal(f.calls.send.length, 0, '目标校验完成前不应出站')
  assert.equal(f.store.all('assistant-works').length, 0, '目标校验完成前不应写待派 Work')
  release.resolve()
  const results = await Promise.all([bounded(first, '派发甲返回'), bounded(second, '派发乙返回')])
  const ok = results.filter((r) => !('error' in r))
  const refused = results.filter((r) => 'error' in r)
  assert.equal(ok.length, 1, '只能有一件派发成功')
  assert.equal(refused.length, 1, '另一件应明确失败')
  assert.equal(refused[0].error, '已有 1 件在跑')
  assert.equal(f.calls.send.length, 1, '超发场景下 send 只能调用一次')
  const works = f.store.all('assistant-works')
  assert.equal(works.length, 1, '台账只占一个名额')
  assert.equal(works[0].id, ok[0].id)
  assert.equal(works[0].state, 'running')
  assert.equal(f.calls.send[0].args.to, 'test/one')
  const sentKey = f.calls.send[0].context.operationKey
  assert.ok(['op-named-a', 'op-named-b'].includes(sentKey))
  assert.equal(works[0].dispatch.key, sentKey)
  assert.equal(activeCount(f.store), 1)

  // 重启后 running 记录仍占容量。
  f.store.close()
  const reopened = new Store(f.path)
  try {
    const calls = emptyCalls()
    const ledger = new Ledger(makePorts(reopened, assistantConfig({ maxRunning: 1 }), calls))
    const afterRestart = await ledger.dispatch('重启后再派', '说明', undefined, false)
    assert.equal(afterRestart.error, '已有 1 件在跑')
    assert.equal(calls.send.length, 0)
  } finally {
    reopened.close()
  }
})

test('F09 点名与自动并发：自动派发先写待派 Work 占位，点名派发随后明确报满', async (t) => {
  const agentsEntered = Promise.withResolvers()
  const agentsRelease = Promise.withResolvers()
  const sendEntered = Promise.withResolvers()
  const sendRelease = Promise.withResolvers()
  const f = fixture(t, {
    maxRunning: 1,
    agents: async () => {
      agentsEntered.resolve()
      await bounded(agentsRelease.promise, '点名目标查询屏障')
      return [{ id: 'test/one', node: 'test', host: 'one', online: true }]
    },
    send: async (args) => {
      sendEntered.resolve()
      await bounded(sendRelease.promise, '自动派发 send 屏障')
      return {
        delegationRef: `delegation:auto-${args.to}`,
        conversation: 'c-auto',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
  })
  const named = f.ledger.dispatch('点名任务', '说明', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-mixed-named',
  })
  await bounded(agentsEntered.promise, '点名查询进入')
  const auto = f.ledger.dispatch('自动任务', '说明', undefined, true, undefined, undefined, undefined, undefined, {
    operationKey: 'op-mixed-auto',
  })
  await bounded(sendEntered.promise, '自动派发进入 send')
  assert.equal(f.calls.send.length, 1)
  assert.equal(f.calls.send[0].args.to, 'auto')
  const pendingWorks = f.store.all('assistant-works')
  assert.equal(pendingWorks.length, 1)
  assert.equal(pendingWorks[0].state, 'dispatching')
  agentsRelease.resolve()
  const namedResult = await bounded(named, '点名派发返回')
  assert.equal(namedResult.error, '已有 1 件在跑')
  assert.equal(f.calls.send.length, 1, '自动派发占位后点名派发不得再出站')
  sendRelease.resolve()
  const autoResult = await bounded(auto, '自动派发返回')
  assert.equal('error' in autoResult, false)
  assert.equal(autoResult.id, pendingWorks[0].id)
  assert.equal(activeCount(f.store), 1)
  assert.equal(f.store.all('assistant-works').length, 1)
})

test('F01 待派 Work 写入前取消：点名校验期间模型取消则不出站、不留记录、名额释放', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = fixture(t, {
    maxRunning: 1,
    agents: async () => {
      entered.resolve()
      await bounded(release.promise, '点名目标查询屏障')
      return [{ id: 'test/one', node: 'test', host: 'one', online: true }]
    },
  })
  const abort = new AbortController()
  const call = f.ledger.dispatch('取消任务', '说明', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-cancel',
    signal: abort.signal,
  })
  await bounded(entered.promise, '进入目标查询')
  abort.abort()
  release.resolve()
  const result = await bounded(call, '取消失败返回')
  assert.equal(result.error, '操作已取消')
  assert.equal(f.calls.send.length, 0, '取消后不得出站')
  assert.equal(f.store.all('assistant-works').length, 0, '取消后不得留下待派 Work')
  assert.equal(activeCount(f.store), 0)
  // 名额释放后可正常派发。
  f.p.send = async (args, context) => {
    f.calls.send.push({ args, context })
    return {
      delegationRef: 'delegation:after-cancel',
      conversation: 'c-after',
      target: { nodeId: 'test', agentId: 'one' },
      progress: { lastActivityAt: NOW },
      disposition: 'pending',
    }
  }
  const again = await f.ledger.dispatch('新任务', '说明', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-after-cancel',
  })
  assert.equal('error' in again, false)
  assert.equal(f.calls.send.length, 1)
  assert.equal(f.store.all('assistant-works').length, 1)
  assert.equal(activeCount(f.store), 1)

  // 服务生命周期信号（p.signal）同样在最终同步段前生效。
  const serviceEntered = Promise.withResolvers()
  const serviceRelease = Promise.withResolvers()
  const g = fixture(t, {
    maxRunning: 1,
    agents: async () => {
      serviceEntered.resolve()
      await bounded(serviceRelease.promise, '服务取消屏障')
      return [{ id: 'test/one', node: 'test', host: 'one', online: true }]
    },
  })
  const second = g.ledger.dispatch('服务取消', '说明', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-service-cancel',
  })
  await bounded(serviceEntered.promise, '进入服务取消目标查询')
  g.controller.abort()
  serviceRelease.resolve()
  const canceled = await bounded(second, '服务取消失败返回')
  assert.equal(canceled.error, '操作已取消')
  assert.equal(g.calls.send.length, 0)
  assert.equal(g.store.all('assistant-works').length, 0)
})

test('F02 Work 已写后模型中止：send 仍独立收尾，回填委派引用并保持 running', async (t) => {
  const sendEntered = Promise.withResolvers()
  const sendRelease = Promise.withResolvers()
  let seenBeforeSend
  const f = fixture(t, {
    maxRunning: 1,
    send: async () => {
      seenBeforeSend = structuredClone(f.store.all('assistant-works'))
      sendEntered.resolve()
      await bounded(sendRelease.promise, 'send 屏障')
      return {
        delegationRef: 'delegation:late-fill',
        conversation: 'c-late-fill',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
  })
  const abort = new AbortController()
  const call = f.ledger.dispatch('已写后中止', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-abort-after-write',
    signal: abort.signal,
  })
  await bounded(sendEntered.promise, '进入 send')
  assert.equal(f.calls.send.length, 1)
  assert.ok(seenBeforeSend, 'send 调用时应已有 Work 落库')
  assert.equal(seenBeforeSend.length, 1)
  assert.equal(seenBeforeSend[0].state, 'dispatching')
  assert.equal(seenBeforeSend[0].dispatch.key, 'op-abort-after-write')
  abort.abort()
  sendRelease.resolve()
  const result = await bounded(call, 'send 返回后收尾')
  assert.equal('error' in result, false, '模型中止不等于取消已派任务')
  assert.equal(result.id, seenBeforeSend[0].id)
  const work = f.ledger.work(result.id)
  assert.equal(work.state, 'running')
  assert.equal(work.delegationRef, 'delegation:late-fill')
  assert.equal(work.conversation, 'c-late-fill')
  assert.equal(activeCount(f.store), 1)
})

test('写库前可证明未写的 send 失败：移除待派占位、返回原文案并释放名额', async (t) => {
  const cases = [
    [new MeshError(-32602, 'to: invalid string'), 'to: invalid string'],
    [new MeshError(-32004, 'Conversation has unresolved work; use its task reference'), 'Conversation has unresolved work; use its task reference'],
    [
      new MeshError(-32004, 'Operation parameters conflict: the same operation key was used with different parameters', 'OPERATION_KEY_CONFLICT'),
      'Operation parameters conflict: the same operation key was used with different parameters',
    ],
    [new MeshError(-32603, '决策请求失败'), '决策请求失败'],
  ]
  for (const [error, expected] of cases) {
    const f = fixture(t, {
      maxRunning: 1,
      send: async () => {
        throw error
      },
    })
    const result = await f.ledger.dispatch('未写失败', '说明', undefined, false, undefined, undefined, undefined, undefined, {
      operationKey: 'op-unwritten',
    })
    assert.deepEqual(result, { error: expected })
    assert.equal(f.store.all('assistant-works').length, 0, '可证未写应移除占位')
    assert.equal(activeCount(f.store), 0, '可证未写应释放名额')
    assert.equal(f.calls.send.length, 1)
    // 释放名额后可重新派发。
    f.p.send = async (args, context) => {
      f.calls.send.push({ args, context })
      return {
        delegationRef: 'delegation:retry',
        conversation: 'c-retry',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    }
    const again = await f.ledger.dispatch('重试任务', '说明', undefined, false)
    assert.equal('error' in again, false)
    assert.equal(f.calls.send.length, 2)
    assert.equal(f.store.all('assistant-works').length, 1)
    assert.equal(f.ledger.work(again.id).state, 'running')
  }
})

test('目标离线：不写 Work、不调用 send、名额不占', async (t) => {
  const f = fixture(t, {
    maxRunning: 1,
    agents: async () => [{ id: 'test/one', node: 'test', host: 'one', online: false }],
  })
  const offline = await f.ledger.dispatch('离线任务', '说明', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-offline',
  })
  assert.deepEqual(offline, { error: '目标 test/one 当前离线' })
  assert.equal(f.calls.send.length, 0)
  assert.equal(f.store.all('assistant-works').length, 0)
  assert.equal(activeCount(f.store), 0)
  f.p.agents = async () => [{ id: 'test/one', node: 'test', host: 'one', online: true }]
  const ok = await f.ledger.dispatch('在线任务', '说明', undefined, true, undefined, undefined, undefined, 'test/one', {
    operationKey: 'op-online',
  })
  assert.equal('error' in ok, false)
  assert.equal(f.calls.send.length, 1)
  assert.equal(f.ledger.work(ok.id).state, 'running')
})

test('无法证明未提交的 send 失败与无 delegationRef 响应：保留待核对占位，不重派、不建卡、重启容量不变', async (t) => {
  const errors = [
    new Error('socket hang up'),
    new MeshError(-32006, 'Invalid peer Task'),
    new MeshError(-32004, 'IPC request timed out', 'TIMEOUT'),
    new MeshError(
      -32004,
      'Operation pending verification: operation index exists but the delegation record is missing; do not resubmit',
      'OPERATION_PENDING_VERIFICATION',
    ),
  ]
  for (const error of errors) {
    const f = fixture(t, {
      maxRunning: 1,
      send: async () => {
        throw error
      },
    })
    const result = await f.ledger.dispatch('待核对任务', '说明', undefined, false, undefined, undefined, undefined, undefined, {
      operationKey: 'op-pending',
    })
    assert.equal(result.error, PENDING)
    const works = f.store.all('assistant-works')
    assert.equal(works.length, 1)
    const w = works[0]
    assert.equal(w.state, 'dispatching')
    assert.equal(w.dispatch.key, 'op-pending')
    assert.equal(w.conclusion, PENDING)
    assert.equal(activeCount(f.store), 1, '待核对占位仍占容量')
    const refused = await f.ledger.dispatch('再派一件', '说明', undefined, false)
    assert.equal(refused.error, '已有 1 件在跑')
    assert.equal(f.calls.send.length, 1, '满额拒绝不得再次调用 send')
    await f.ledger.check(true)
    await f.ledger.check(true)
    assert.equal(f.calls.get, 0, 'check(true) 不得查询待派候选')
    assert.equal(f.calls.send.length, 1, 'check(true) 不得重派')
    assert.equal(f.ledger.actions().length, 0, '待核对占位不建恢复卡')
    const board = f.ledger.board()
    const summary = f.ledger.summary()
    assert.equal(board.running.length, 0)
    assert.equal(board.pending.length, 1)
    const view = board.pending[0]
    assert.equal(view.id, w.id)
    assert.equal(view.state, 'unknown')
    assert.equal(view.conclusion, PENDING)
    assert.equal(Object.hasOwn(view, 'dispatch'), false)
    assert.equal(Object.hasOwn(view, 'delegationRef'), false)
    const exposed = JSON.stringify({ board, summary })
    assert.ok(!exposed.includes('op-pending'), '公开视图不得暴露内部操作键')
    assert.ok(!exposed.includes('delegation:'), '公开视图不得暴露 delegationRef')
    const read = await f.ledger
      .tools(false, () => {})
      .get('work_read')
      .run(JSON.stringify({ id: w.id, steps: 5 }))
    assert.equal(read.conclusion, PENDING)
    assert.deepEqual(read.steps, [])
  }

  // 无 delegationRef 的 error envelope 也不能证明未写，按待核对保留。
  const noRef = fixture(t, { maxRunning: 1, send: async () => ({ error: '未返回委派引用' }) })
  const noRefResult = await noRef.ledger.dispatch('无引用响应', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-no-ref',
  })
  assert.equal(noRefResult.error, PENDING)
  assert.equal(noRef.calls.send.length, 1)
  const noRefWorks = noRef.store.all('assistant-works')
  assert.equal(noRefWorks.length, 1)
  assert.equal(noRefWorks[0].state, 'dispatching')
  assert.equal(noRefWorks[0].conclusion, PENDING)

  // 使用隔离文件库验证重启后待核对记录与容量保持。
  const persistent = fixture(t, {
    maxRunning: 1,
    send: async () => {
      throw new Error('connection reset')
    },
  })
  const pending = await persistent.ledger.dispatch('重启待核对', '说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-restart-pending',
  })
  assert.equal(pending.error, PENDING)
  const id = persistent.store.all('assistant-works')[0].id
  persistent.store.close()
  const reopened = new Store(persistent.path)
  try {
    const calls = emptyCalls()
    const ledger = new Ledger(makePorts(reopened, assistantConfig({ maxRunning: 1 }), calls))
    await ledger.check(true)
    assert.equal(calls.send.length, 0)
    assert.equal(calls.get, 0)
    assert.equal(ledger.actions().length, 0)
    const works = reopened.all('assistant-works')
    assert.equal(works.length, 1)
    assert.equal(works[0].id, id)
    assert.equal(works[0].state, 'dispatching')
    assert.equal(ledger.board().pending[0].id, id)
    assert.equal(ledger.board().running.length, 0)
    const refused = await ledger.dispatch('重启后再派', '说明', undefined, false)
    assert.equal(refused.error, '已有 1 件在跑')
    assert.equal(calls.send.length, 0, '重启后待核对占位仍阻止超发')
  } finally {
    reopened.close()
  }
})

test('同一内部操作键：待派期间复用原 Work，同键异参报告冲突，不重复调用 send', async (t) => {
  const sendEntered = Promise.withResolvers()
  const sendRelease = Promise.withResolvers()
  const f = fixture(t, {
    maxRunning: 2,
    send: async () => {
      sendEntered.resolve()
      await bounded(sendRelease.promise, 'send 屏障')
      return {
        delegationRef: 'delegation:dup',
        conversation: 'c-dup',
        target: { nodeId: 'test', agentId: 'one' },
        progress: { lastActivityAt: NOW },
        disposition: 'pending',
      }
    },
  })
  const first = f.ledger.dispatch('同一任务', '同一说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-dup',
  })
  await bounded(sendEntered.promise, '进入 send')
  const same = await f.ledger.dispatch('同一任务', '同一说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-dup',
  })
  assert.equal('error' in same, false)
  const works = f.store.all('assistant-works')
  assert.equal(works.length, 1)
  assert.equal(same.id, works[0].id)
  const conflict = await f.ledger.dispatch('同一任务', '不同说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-dup',
  })
  assert.equal(conflict.error, '同一操作参数不一致')
  assert.equal(f.calls.send.length, 1)
  sendRelease.resolve()
  const done = await bounded(first, '首派返回')
  assert.equal('error' in done, false)
  assert.equal(f.calls.send.length, 1)
  assert.equal(f.calls.send[0].context.operationKey, 'op-dup')
  // 已完成记录同键同参仍复用原 Work，不重新出站。
  const again = await f.ledger.dispatch('同一任务', '同一说明', undefined, false, undefined, undefined, undefined, undefined, {
    operationKey: 'op-dup',
  })
  assert.equal(again.id, works[0].id)
  assert.equal(f.calls.send.length, 1)
})

test('真实助理工具路径：轮内内部键随第二参数传给 send 并持久化在 Work 元数据中', async (t) => {
  const dir = tmpRoot('mesh-test-dispatch-assistant-')
  const path = join(dir, 'mesh.db')
  const store = new Store(path)
  const errors = []
  const calls = emptyCalls()
  const toolSignal = new AbortController().signal
  let captured
  const brain = {
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => true,
    async abort() {},
    async compact() {},
    async turn({ tools }) {
      const tool = tools.find((item) => item.name === 'work_create')
      captured = await tool.run({ title: '自动派活', brief: '说明' }, { toolCallId: 'raw-tool-call', signal: toolSignal, conclude() {} })
      return '完成'
    },
  }
  const config = assistantConfig({ maxRunning: 5 })
  let assistant
  const p = {
    ...recordPorts(store),
    stateDir: dir,
    config,
    now: () => NOW,
    signal: new AbortController().signal,
    report: (error) => errors.push(error),
    brain,
    send: (args, context) => p.send(args, context),
    get: async () => {
      calls.get++
      return { disposition: 'pending', progress: { lastActivityAt: NOW } }
    },
    steps: async () => {
      calls.steps++
      return { steps: [] }
    },
    ack: () => {
      calls.ack++
    },
  }
  p.send = async (args, context) => {
    calls.send.push({ args, context })
    return {
      delegationRef: 'delegation:tool-1',
      conversation: 'c-tool-1',
      target: { nodeId: 'test', agentId: 'one' },
      progress: { lastActivityAt: NOW },
      disposition: 'pending',
    }
  }
  assistant = new Assistant(p)
  t.after(async () => {
    await assistant.ready
    await assistant.idle()
    if (!store.closed) store.close()
    rmSync(dir, { recursive: true, force: true })
    assert.deepEqual(errors, [])
  })
  const turnId = 'turn-write-1'
  await assistant.run({ id: turnId, input: '派个活', origin: 'user' })
  const expected = digest(['assistant', turnId, 1])
  assert.equal(calls.send.length, 1)
  assert.deepEqual(calls.send[0].context, { operationKey: expected })
  assert.equal(Object.hasOwn(calls.send[0].args, 'operationKey'), false, '内部键不得混入 send 参数体')
  const works = store.all('assistant-works')
  assert.equal(works.length, 1)
  assert.equal(works[0].dispatch.key, expected)
  assert.equal(works[0].dispatch.operation, 'work_create')
  assert.equal(works[0].dispatch.target, 'auto')
  assert.equal(works[0].state, 'running')
  assert.equal(works[0].delegationRef, 'delegation:tool-1')
  assert.equal(captured.id, works[0].id)
})

test('提议批准使用稳定操作键：重复答复不重放，无法证明提交时保留待核对而不建失败记录', async (t) => {
  const f = fixture(t, { maxRunning: 2 })
  const action = f.ledger.action('proposal', '标题', '交办')
  const key = digest(['assistant-action', action.id])
  await f.ledger.answer(action.id, { decision: '去办' })
  assert.equal(f.calls.send.length, 1)
  assert.deepEqual(f.calls.send[0].context, { operationKey: key })
  const works = f.store.all('assistant-works')
  assert.equal(works.length, 1)
  assert.equal(works[0].dispatch.key, key)
  assert.equal(works[0].state, 'running')
  await assert.rejects(f.ledger.answer(action.id, { decision: '去办' }), /卡片已答或不存在/)
  assert.equal(f.calls.send.length, 1, '已消费的提议不得重复派发')
  assert.equal(f.store.all('assistant-works').length, 1)

  const pendingFixture = fixture(t, {
    maxRunning: 2,
    send: async () => {
      throw new Error('socket hang up')
    },
  })
  const pendingAction = pendingFixture.ledger.action('proposal', '待核对提议', '交办')
  const pendingKey = digest(['assistant-action', pendingAction.id])
  const settled = await pendingFixture.ledger.answer(pendingAction.id, { decision: '去办' })
  assert.deepEqual(settled, { ok: true })
  assert.equal(pendingFixture.calls.send.length, 1)
  assert.deepEqual(pendingFixture.calls.send[0].context, { operationKey: pendingKey })
  const saved = pendingFixture.store.get('assistant-actions', pendingAction.id)
  assert.ok(saved.answeredAt != null)
  assert.equal(saved.failure, undefined, '待核对不应标记答复失败')
  const pendingWorks = pendingFixture.store.all('assistant-works')
  assert.equal(pendingWorks.length, 1, '待核对不应再建失败 Work')
  assert.equal(pendingWorks[0].state, 'dispatching')
  assert.equal(pendingWorks[0].dispatch.key, pendingKey)
  assert.equal(pendingWorks[0].conclusion, PENDING)
  assert.equal(pendingFixture.ledger.actions().length, 0)
})

test('续派沿用原 Work 与会话：先写带操作键的派发意图再发送，成功后换成新引用', async (t) => {
  let duringSend
  const f = fixture(t, { maxRunning: 2 })
  const original = await f.ledger.dispatch('原任务', '原说明')
  assert.equal(f.calls.send.length, 1)
  assert.equal(f.calls.send[0].args.to, 'auto')
  assert.ok(f.calls.send[0].args.text.endsWith('\n原说明'))
  assert.deepEqual(f.calls.send[0].context, { operationKey: f.ledger.work(original.id).dispatch.key })
  f.ledger.finish(f.ledger.work(original.id), 'done', '结论：完成')
  const previous = f.ledger.work(original.id)
  const conversation = previous.conversation
  const { send } = f.p
  f.p.send = (args, context) => {
    duringSend = structuredClone(f.ledger.work(original.id))
    return send(args, context)
  }
  const continued = await f.ledger.dispatch('原任务', '继续补充', previous, true)
  assert.equal('error' in continued, false)
  assert.equal(continued.id, original.id)
  assert.equal(f.calls.send.length, 2)
  const call = f.calls.send[1]
  assert.deepEqual(call.args, { to: previous.to, text: '继续补充', waitMs: 0, conversation })
  assert.equal(duringSend.state, 'dispatching', '发送前意图已落库')
  assert.equal(duringSend.dispatch.operation, 'work_continue')
  assert.equal(duringSend.delegationRef, previous.delegationRef, '新引用写回前仍能查到上一轮')
  assert.equal(duringSend.conclusion, undefined, '上一轮结论不带入新一轮')
  assert.ok(duringSend.dispatch.key)
  assert.deepEqual(call.context, { operationKey: duringSend.dispatch.key })
  const works = f.store.all('assistant-works')
  assert.equal(works.length, 1, '续派不得新增 Work')
  const current = f.ledger.work(original.id)
  assert.equal(current.state, 'running')
  assert.equal(current.delegationRef, 'delegation:new-2')
  assert.ok(current.timeline.some((item) => item.text === '续派：继续补充'))

  // 服务关闭后不再续派。
  f.controller.abort()
  const canceled = await f.ledger.dispatch('原任务', '再续', f.ledger.work(original.id), true)
  assert.deepEqual(canceled, { error: '操作已取消' })
  assert.equal(f.calls.send.length, 2)
})

test('续派失败：可证未写时恢复原记录并抛出原错误，无法证明时保留待核对且不自动重发', async (t) => {
  const f = fixture(t, { maxRunning: 2 })
  const original = await f.ledger.dispatch('原任务', '原说明')
  f.ledger.finish(f.ledger.work(original.id), 'done', '结论：完成')
  const previous = f.ledger.work(original.id)
  f.p.send = async (args, context) => {
    f.calls.send.push({ args, context })
    throw new MeshError(-32004, 'Conversation has unresolved work')
  }
  await assert.rejects(f.ledger.dispatch('原任务', '继续', structuredClone(previous), true), { message: 'Conversation has unresolved work' })
  assert.deepEqual(f.ledger.work(original.id), previous)

  f.p.send = async (args, context) => {
    f.calls.send.push({ args, context })
    throw new Error('socket hang up')
  }
  assert.deepEqual(await f.ledger.dispatch('原任务', '继续', structuredClone(previous), true), { error: PENDING })
  const pending = f.ledger.work(original.id)
  assert.equal(pending.state, 'dispatching')
  assert.equal(pending.dispatch.key, f.calls.send.at(-1).context.operationKey)
  assert.equal(pending.conclusion, PENDING)
  await f.ledger.check(true)
  assert.equal(f.calls.send.length, 3, '重启检查不得自动重发')
  assert.equal(f.store.all('assistant-works').length, 1)
})
