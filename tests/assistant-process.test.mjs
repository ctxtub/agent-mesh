// provenance: synthetic — 用大脑转录模块的事件形状，验证处理过程的收集、保存、读取和到期。
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { channelDeclarations } from '@agent-mesh/base'
import { Store } from '@agent-mesh/store'
import { TOOL_LABELS, TurnProcess } from '../packages/assistant/assistant/lib/process.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { toTranscript } from '../packages/assistant/brain/lib/transcript.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const DAY = 86400000
const message = (id, ...content) => ({ type: 'assistant/message', time: 1, data: { message: { id, content }, usage: { inputTokens: 3, outputTokens: 2 } } })
const call = (callId, name, args) => ({ type: 'tool/call', time: 2, data: { callId, name, arguments: JSON.stringify(args) } })
const result = (toolCallId, value) => ({
  type: 'tool/result',
  time: 5,
  data: { message: { toolCallId, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] } },
})
const reasoning = (text) => ({ type: 'reasoning', text })
const text = (value) => ({ type: 'text', text: value })
const feed = (sink, ...events) => {
  for (const event of events.flatMap(toTranscript)) sink(event)
}

function fixture(t, turn) {
  const store = new Store(':memory:')
  const clock = { now: Date.parse('2026-12-22T10:00:00+08:00') }
  const a = new Assistant({
    ...recordPorts(store),
    stateDir: tmpRoot(),
    brain: {
      turn,
      abort: async () => {},
      compact: async () => false,
      hasHistory: () => false,
      status: () => ({ engine: 'dsh', state: 'ready', model: 'm' }),
      close: async () => {},
    },
    signal: new AbortController().signal,
    now: () => clock.now,
    report() {},
    config: validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant,
    declarations: channelDeclarations,
    ack() {},
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  return { a, store, clock, process: (id) => a.view({ panel: 'process', id }), turns: () => a.view().conversation.turns }
}

test('处理中就能看到过程，结束后保存；回复不重复算一步，结果里的 JSON 不进页面', async (t) => {
  const seen = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const f = fixture(t, async ({ onEvent }) => {
    feed(onEvent, message('m1', reasoning('先看任务'), text('我查一下')), call('c1', 'work_list', {}), result('c1', { items: [1] }))
    feed(onEvent, call('c2', 'todo_add', { title: '买牛奶', id: 't-1' }), result('c2', { error: '标题重复' }))
    seen.resolve()
    await gate.promise
    feed(onEvent, message('m2', text('办好了')))
    return '办好了'
  })
  const { turnId } = f.a.turn('加个待办')
  await seen.promise
  assert.equal(f.a.view().conversation.active[0].steps, 4)
  assert.equal(f.process(turnId).events.length, 6)
  gate.resolve()
  await f.a.idle()

  assert.equal(f.turns()[0].steps, 4)
  const { events } = f.process(turnId)
  assert.deepEqual(
    events.map(({ seq }) => seq),
    [1, 2, 3, 4, 5, 6, 7],
  )
  const shown = events.map(({ event }) => event.display)
  assert.deepEqual(
    shown.map(({ cat }) => cat),
    ['reasoning', 'assistant', 'tool-call', 'tool-result', 'tool-call', 'tool-result', 'turn-end'],
  )
  assert.deepEqual([shown[2].kind, shown[2].title, shown[2].arg], ['read', '任务列表', null])
  assert.deepEqual([shown[4].kind, shown[4].arg, 'rawInput' in shown[4]], ['edit', '待办：买牛奶', false])
  assert.deepEqual([shown[3].output, shown[5].output, shown[5].status], [null, '标题重复', 'failed'])
  assert.equal(shown[6].reason, 'TASK_STATE_COMPLETED')
})

test('没有步骤的轮次不保存过程；失败的轮次标明中断', async (t) => {
  let count = 0
  const f = fixture(t, async ({ onEvent }) => {
    if (!count++) {
      feed(onEvent, message('m1', text('好')))
      return '好'
    }
    feed(onEvent, call('c1', 'mcp__docs__search', { query: '甲' }))
    throw new Error('上游故障')
  })
  f.a.turn('直接答')
  const { turnId } = f.a.turn('查资料')
  await f.a.idle()
  assert.deepEqual(
    f.turns().map(({ steps }) => steps),
    [undefined, 1],
  )
  assert.equal(f.store.all('assistant-process').length, 1)
  const [step, end] = f.process(turnId).events.map(({ event }) => event.display)
  assert.deepEqual([step.title, step.arg, end.reason], ['docs · search', '甲', 'TASK_STATE_FAILED'])
})

test('过程到期后轮次不再显示步数，读取返回空', async (t) => {
  const f = fixture(t, async ({ onEvent }) => {
    feed(onEvent, call('c1', 'work_list', {}))
    return '好'
  })
  const { turnId } = f.a.turn('看看')
  await f.a.idle()
  f.clock.now += 31 * DAY
  assert.equal(f.turns()[0].steps, undefined)
  f.store.del('assistant-process', turnId)
  assert.deepEqual(f.process(turnId), { id: turnId, events: [] })
  assert.throws(() => f.a.view({ panel: 'process' }), { code: -32602 })
})

test('过程超过上限时停止收集并标明不完整', () => {
  const process = new TurnProcess()
  for (let i = 0; i < 405; i++) feed((event) => process.add(event), message(`m${i}`, text(`第 ${i} 段`)))
  const { events, truncated } = process.view(1)
  assert.deepEqual([events.length, truncated], [400, true])
  const large = new TurnProcess()
  feed((event) => large.add(event), message('a', text('甲'.repeat(100000))), message('b', text('短')))
  assert.deepEqual([large.view(1).events.length, large.view(1).truncated], [0, true])
})

test('助理自己的每个工具都有页面上的说法', () => {
  const dir = new URL('../packages/assistant/assistant/src/', import.meta.url)
  const names = new Set()
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts')))
    for (const [, name] of readFileSync(new URL(file, dir), 'utf8').matchAll(/\badd\(\s*'([a-z_]+)'/g)) names.add(name)
  assert.ok(names.size > 20)
  assert.deepEqual([...names].filter((name) => !TOOL_LABELS[name]).sort(), [])
})
