// provenance: synthetic — 内存库、假 Brain、受控派发端口和合成信号，经真实 Assistant 服务路径验证工具上下文。
import assert from 'node:assert/strict'
import test from 'node:test'
import { digest } from '@agent-mesh/kernel/crypto'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

function bounded(promise, label, timeoutMs = 4000) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`屏障等待超时：${label}`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function makeBrain(handler) {
  let turns = 0
  const brain = {
    abortCount: 0,
    status: () => ({ engine: 'dsh', state: 'ready', version: '0.3.0-rc.4', model: 'gemini-helium' }),
    hasHistory: () => turns > 0,
    async abort() {
      brain.abortCount++
    },
    async compact() {},
    async turn(args) {
      turns++
      return handler(args)
    },
  }
  return brain
}

function fixture(t, { turn, options = {}, agents } = {}) {
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-18T15:00:00Z') }
  const controller = new AbortController()
  const sent = []
  const errors = []
  const dispatches = []
  const config = validateAutomation(
    { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), patrol: { enabled: false }, ...options } },
    { role: 'primary' },
  ).assistant
  const brain = makeBrain(turn)
  const p = {
    ...recordPorts(store),
    stateDir: tmpRoot(),
    signal: controller.signal,
    now: () => clock.now,
    config,
    report: (e) => errors.push(e),
    brain,
    ...(agents ? { agents } : {}),
    send: async (args) => {
      sent.push(args)
      return {
        delegationRef: `delegation:d${sent.length}`,
        conversation: `c${sent.length}`,
        target: { nodeId: 'test', agentId: 'one' },
        disposition: 'pending',
      }
    },
    get: async () => ({ disposition: 'pending', progress: { lastActivityAt: clock.now } }),
    steps: async () => ({ steps: [] }),
    ack: () => {},
  }
  const a = new Assistant(p)
  const original = a.ledger.dispatch.bind(a.ledger)
  a.ledger.dispatch = async (...args) => {
    dispatches.push({ args, context: args[8] })
    return original(...args)
  }
  t.after(async () => {
    await a.ready
    await a.idle()
    store.close()
    assert.deepEqual(errors, [], `未预期的错误：${errors.map((error) => error?.message ?? String(error)).join('; ')}`)
  })
  return { a, p, store, clock, controller, brain, sent, errors, dispatches }
}

test('同轮相同 SDK 调用 ID 两次合法调用生成不同内部键，原始 ID 仅追踪且参数不能注入内部字段', async (t) => {
  let capturedSchema
  let sdkSignal
  const collected = {}
  const { a, sent, dispatches } = fixture(t, {
    turn: async ({ tools }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      capturedSchema = tool.parameters
      sdkSignal = new AbortController().signal
      const context = { toolCallId: 'same-sdk-id', signal: sdkSignal }
      collected.first = await tool.run({ title: '一', brief: '说明一' }, context)
      collected.second = await tool.run({ title: '二', brief: '说明二' }, context)
      collected.injected = await tool.run({ title: '注入', brief: '说明', operationKey: 'model-value' }, context)
      return '完成'
    },
  })
  const { turnId } = a.turn('派两件')
  await a.idle()
  assert.equal(dispatches.length, 2)
  assert.equal(sent.length, 2)
  assert.ok(collected.first?.id)
  assert.ok(collected.second?.id)
  const injected = collected.injected
  assert.match(injected.error, /工具参数无效/)
  const first = dispatches[0].context
  const second = dispatches[1].context
  assert.equal(first.operationKey, digest(['assistant', turnId, 1]))
  assert.equal(second.operationKey, digest(['assistant', turnId, 2]))
  assert.notEqual(first.operationKey, second.operationKey)
  assert.equal(first.toolCallId, 'same-sdk-id')
  assert.equal(second.toolCallId, 'same-sdk-id')
  assert.equal(first.signal, sdkSignal)
  assert.equal(second.signal, sdkSignal)
  assert.deepEqual(Object.keys(capturedSchema.properties).sort(), ['acceptance', 'brief', 'target', 'title'])
  assert.doesNotMatch(JSON.stringify(capturedSchema), /operationKey|toolCallId|signal/)
})

test('跨轮次相同 SDK ID 和序号生成不同键，直接调用工具也能派活', async (t) => {
  const { a, sent, dispatches } = fixture(t, {
    options: { maxRunning: 10 },
    turn: async ({ tools, input }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      const label = ['第一轮', '第二轮'].find((value) => input.endsWith(value))
      if (label) {
        await tool.run({ title: label, brief: '说明' }, { toolCallId: 'repeat-id', signal: new AbortController().signal, conclude() {} })
      } else {
        await tool.run({ title: '定时派活', brief: '说明' }, { toolCallId: 'schedule-id', signal: new AbortController().signal, conclude() {} })
      }
      return '完成'
    },
  })
  await a.run({ id: 'round-1', input: '第一轮', origin: 'user' })
  await a.run({ id: 'round-2', input: '第二轮', origin: 'user' })
  a.schedule({ jobId: 'job-1', title: '定时', text: '触发', runId: 'run-1' })
  await a.idle()
  assert.equal(dispatches[0].context.operationKey, digest(['assistant', 'round-1', 1]))
  assert.equal(dispatches[1].context.operationKey, digest(['assistant', 'round-2', 1]))
  assert.notEqual(dispatches[0].context.operationKey, dispatches[1].context.operationKey)
  assert.equal(dispatches[0].context.toolCallId, 'repeat-id')
  assert.equal(dispatches[1].context.toolCallId, 'repeat-id')
  assert.equal(dispatches[2].context.toolCallId, 'schedule-id')
  assert.equal(dispatches[2].context.signal instanceof AbortSignal, true)
  const scheduleTurn = a.history().turns.find((x) => x.origin === 'schedule')
  assert.equal(dispatches[2].context.operationKey, digest(['assistant', scheduleTurn.id, 1]))

  const direct = a.ledger.tools(true, () => {}).get('work_create')
  const work = await direct.run(JSON.stringify({ title: '直调', brief: '说明' }))
  assert.ok(work.id)
  assert.equal(dispatches.at(-1).context, undefined)
  assert.equal(sent.length, 4)
})

test('相同 SDK ID 并发调用按进入顺序分配序号，首个点名查询阻塞时第二个先完成', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const collected = {}
  const { a, sent, dispatches } = fixture(t, {
    options: { maxRunning: 10 },
    agents: async () => {
      entered.resolve()
      await bounded(release.promise, '点名查询门闩')
      return [{ id: 'test/one', node: 'test', host: 'one', online: true }]
    },
    turn: async ({ tools }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      const signal = new AbortController().signal
      collected.signal = signal
      const context = { toolCallId: 'same-concurrent', signal }
      let firstSettled = false
      try {
        const first = tool.run({ title: '先进入', brief: '说明', target: 'test/one' }, context)
        first.then(
          () => {
            firstSettled = true
          },
          () => {
            firstSettled = true
          },
        )
        await bounded(entered.promise, '进入点名查询')
        collected.second = await tool.run({ title: '后进入', brief: '说明' }, context)
        collected.secondBeforeFirst = !firstSettled
        release.resolve()
        collected.first = await bounded(first, '等待阻塞点名派发')
        return '完成'
      } finally {
        release.resolve()
      }
    },
  })
  await a.run({ id: 'concurrent-turn', input: '并发派活', origin: 'user' })
  assert.equal(dispatches.length, 2)
  assert.equal(sent.length, 2)
  assert.equal(collected.secondBeforeFirst, true)
  assert.ok(collected.first?.id)
  assert.ok(collected.second?.id)
  const [firstDispatch, secondDispatch] = dispatches
  assert.equal(firstDispatch.context.operationKey, digest(['assistant', 'concurrent-turn', 1]))
  assert.equal(secondDispatch.context.operationKey, digest(['assistant', 'concurrent-turn', 2]))
  assert.notEqual(firstDispatch.context.operationKey, secondDispatch.context.operationKey)
  assert.equal(firstDispatch.context.toolCallId, 'same-concurrent')
  assert.equal(secondDispatch.context.toolCallId, 'same-concurrent')
  assert.equal(firstDispatch.context.signal, collected.signal)
  assert.equal(secondDispatch.context.signal, collected.signal)
  assert.equal(collected.first.title, '先进入')
  assert.equal(collected.second.title, '后进入')
  assert.equal(a.ledger.work(collected.first.id).state, 'running')
  assert.equal(a.ledger.work(collected.second.id).state, 'running')
})

test('取消后不开始工具，约定目标校验后复查取消，发送开始后不因模型取消丢失任务', async (t) => {
  const firstRun = {}
  const first = fixture(t, {
    turn: async ({ tools }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      const aborted = new AbortController()
      aborted.abort()
      firstRun.beforeSdk = await tool.run({ title: '取消一', brief: '说明' }, { toolCallId: 'c1', signal: aborted.signal }).catch((error) => error)
      return '完成'
    },
  })
  await first.a.run({ id: 'cancel-before-sdk', input: '模型取消后不开始', origin: 'user' })
  const beforeSdk = firstRun.beforeSdk
  assert.equal(beforeSdk.name, 'AbortError')
  assert.equal(first.dispatches.length, 0)
  assert.equal(first.sent.length, 0)

  const secondRun = {}
  const second = fixture(t, {
    turn: async ({ tools }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      second.controller.abort()
      secondRun.beforeService = await tool
        .run({ title: '取消二', brief: '说明' }, { toolCallId: 'c2', signal: new AbortController().signal, conclude() {} })
        .catch((error) => error)
      return '完成'
    },
  })
  await second.a.run({ id: 'cancel-before-service', input: '服务取消后不开始', origin: 'user' })
  assert.equal(secondRun.beforeService.name, 'AbortError')
  assert.equal(second.dispatches.length, 0)
  assert.equal(second.sent.length, 0)

  const agentsEntered = Promise.withResolvers()
  const agentsRelease = Promise.withResolvers()
  const sendEntered = Promise.withResolvers()
  const sendRelease = Promise.withResolvers()
  const thirdRun = {}
  const third = fixture(t, {
    options: { maxRunning: 10 },
    agents: async () => {
      agentsEntered.resolve()
      await bounded(agentsRelease.promise, 'agents 门闩')
      return [{ id: 'test/one', node: 'test', host: 'one', online: true }]
    },
    turn: async ({ tools }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      try {
        const firstAbort = new AbortController()
        const first = tool.run({ title: '目标任务', brief: '说明', target: 'test/one' }, { toolCallId: 'agents-cancel', signal: firstAbort.signal })
        await bounded(agentsEntered.promise, '进入点名查询')
        firstAbort.abort()
        agentsRelease.resolve()
        thirdRun.first = await bounded(first, '取消后点名派发返回')
        thirdRun.sentAfterFirst = third.sent.length

        const sendAbort = new AbortController()
        thirdRun.sendSignal = sendAbort.signal
        const call = tool.run({ title: '发送中取消', brief: '说明' }, { toolCallId: 'send-cancel', signal: thirdRun.sendSignal })
        await bounded(sendEntered.promise, '进入发送')
        sendAbort.abort()
        sendRelease.resolve()
        thirdRun.second = await bounded(call, '发送中派发返回')
        return '完成'
      } finally {
        agentsRelease.resolve()
        sendRelease.resolve()
      }
    },
  })
  third.p.send = async (args) => {
    third.sent.push(args)
    sendEntered.resolve()
    await bounded(sendRelease.promise, 'send 门闩')
    return { delegationRef: 'delegation:send-cancel', conversation: 'c-send', target: { nodeId: 'test', agentId: 'one' }, disposition: 'pending' }
  }
  await third.a.run({ id: 'cancel-during', input: '取消边界', origin: 'user' })
  assert.match(thirdRun.first.error, /取消/)
  assert.equal(thirdRun.sentAfterFirst, 0)
  assert.equal(third.sent.length, 1)
  assert.equal(third.dispatches.length, 2)
  assert.equal(third.dispatches[0].context.toolCallId, 'agents-cancel')
  assert.equal(third.dispatches[1].context.toolCallId, 'send-cancel')
  assert.equal(third.dispatches[1].context.signal, thirdRun.sendSignal)
  assert.equal(thirdRun.sendSignal.aborted, true)
  assert.ok(thirdRun.second.id)
  assert.equal(third.a.ledger.work(thirdRun.second.id).state, 'running')
})

test('本轮工具序号沿用 12 次上限，第 13 次不执行且前 12 个内部键递增', async (t) => {
  const results = []
  let signal
  let concluded = 0
  const { a, brain, sent, dispatches } = fixture(t, {
    options: { maxRunning: 20 },
    turn: async ({ tools }) => {
      const tool = tools.find((x) => x.name === 'work_create')
      signal = new AbortController().signal
      for (let i = 0; i < 13; i++) {
        results.push(await tool.run({ title: `任务${i}`, brief: '说明' }, { toolCallId: 'limit-id', signal, conclude: () => concluded++ }))
      }
      return '不应返回'
    },
  })
  await a.run({ id: 'limit-turn', input: '连续派活', origin: 'user' })
  assert.equal(dispatches.length, 12)
  assert.equal(sent.length, 12)
  assert.equal(results[12].error, '本轮工具调用已达上限')
  assert.equal(brain.abortCount, 0)
  assert.equal(concluded, 1)
  assert.deepEqual(
    dispatches.map((item) => item.context.operationKey),
    Array.from({ length: 12 }, (_, i) => digest(['assistant', 'limit-turn', i + 1])),
  )
  assert.equal(new Set(dispatches.map((item) => item.context.operationKey)).size, 12)
  assert.ok(dispatches.every((item) => item.context.toolCallId === 'limit-id' && item.context.signal === signal))
  assert.equal(a.history().turns.at(-1).reply, '本轮工具调用已达上限，请查看任务进展。')
})
