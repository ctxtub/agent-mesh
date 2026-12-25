// provenance: synthetic — 内存 KV、假渠道状态与脚本化大脑，验证助理运行日志的形状、合并、筛选和各来源。
import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { AssistantLogs } from '../packages/assistant/assistant/lib/logs.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const T0 = Date.parse('2026-12-22T04:00:00Z')
function setup(t) {
  const store = new Store(':memory:')
  const clock = { now: T0 }
  t.after(() => store.closed || store.close())
  const logs = new AssistantLogs({ store, now: () => clock.now, clean: (s) => s.replaceAll('sk-private', '[REDACTED]') })
  return { store, clock, logs }
}

test('日志按时间倒序分页、按等级筛选，写入前脱敏并截短', (t) => {
  const { store, clock, logs } = setup(t)
  for (let i = 0; i < 25; i++) {
    clock.now = T0 + i
    logs.write(i % 5 ? 'info' : 'error', '微信', `第 ${i} 条 sk-private`)
  }
  const first = logs.page(1, 20)
  assert.equal(first.total, 25)
  assert.equal(first.pages, 2)
  assert.equal(first.items[0].text, '第 24 条 [REDACTED]')
  assert.deepEqual(logs.page(2, 20).items.length, 5)
  const errors = logs.page(1, 20, 'error')
  assert.deepEqual(
    errors.items.map((i) => i.text.match(/\d+/)[0]),
    ['20', '15', '10', '5', '0'],
  )
  assert.equal(errors.pages, 1)
  logs.write('info', '模型', '长'.repeat(900), T0 + 99)
  assert.equal(logs.page(1, 1).items[0].text.length, 500)
  store.close()
  logs.write('error', '微信', '关库之后不写也不抛错')
})

test('十分钟内内容相同的合并计数并更新时间，超过后另起一条', (t) => {
  const { clock, logs } = setup(t)
  logs.write('error', '飞书', '连接断开')
  clock.now += 60_000
  logs.write('error', '飞书', '连接断开')
  logs.write('error', '微信', '连接断开')
  assert.deepEqual(
    logs
      .page(1, 20)
      .items.map(({ source, at, count }) => [source, at - T0, count])
      .sort(),
    [
      ['微信', 60_000, undefined],
      ['飞书', 60_000, 2],
    ].sort(),
  )
  clock.now += 10 * 60_000
  logs.write('error', '飞书', '连接断开')
  assert.equal(logs.page(1, 20).total, 3)
})

test('助理的对话、出错和渠道状态变化都进日志，不含对话正文', async (t) => {
  const { store, clock, logs } = setup(t)
  const statuses = [{ kind: 'loop', enabled: true, state: 'connected' }]
  const brain = createScriptedBrain(async () => {
    if (clock.fail) throw new Error('模型超时')
    return { content: '机密答复', toolCalls: [] }
  })
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } }, { role: 'primary' }).assistant
  const a = new Assistant({
    ...recordPorts(store),
    config,
    brain,
    logs,
    stateDir: tmpRoot(),
    signal: new AbortController().signal,
    now: () => clock.now,
    channels: { get: () => undefined, statuses: () => statuses },
    declarations: [{ id: 'loop', name: '回环' }],
    report: (e, source = '助理') => logs.write('error', source, e.message),
    log: (...args) => logs.write(...args),
  })
  t.after(() => a.close())
  await a.tick()
  await a.tick()
  a.turn('机密提问')
  await a.idle()
  clock.fail = true
  a.turn('再问一次')
  await a.idle()
  statuses[0] = { ...statuses[0], state: 'error', lastError: '令牌失效' }
  await a.tick()
  const lines = a.view({ panel: 'logs' }).items.map((i) => `${i.level} ${i.source} ${i.text}`)
  for (const line of [
    'info 回环 已连接',
    'info 对话 已回复（用时 0.0 秒）',
    'error 对话 模型超时',
    'warn 对话 处理失败（用时 0.0 秒）',
    'warn 回环 连接异常：令牌失效',
  ])
    assert.equal(lines.filter((l) => l === line).length, 1, `${line}\n${lines.join('\n')}`)
  assert.doesNotMatch(lines.join(), /机密/)
  assert.ok(a.view({ panel: 'logs', level: 'warn' }).items.every((i) => i.level === 'warn'))
  assert.throws(() => a.view({ panel: 'logs', level: 'debug' }), { code: -32602 })
  assert.throws(() => a.view({ level: 'error' }), { code: -32602 })
})
