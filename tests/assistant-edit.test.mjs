// provenance: synthetic — 假渠道、脚本大脑；换模型的用例用真实 DSH 大脑连本机假模型，不连接真实模型、渠道或记忆库。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parseAssistantCommand } from '@agent-mesh/sdk/console-http'
import { fakeLlm } from './fixtures/fake-llm.mjs'
import { assistantHost, CHANNELS } from './helpers/assistant-host.mjs'
import { fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot, until } from './helpers.mjs'

async function setup(t, { assistant, ...options } = {}) {
  const stateDir = tmpRoot()
  const clock = { now: Date.parse('2026-12-22T09:30:00Z') }
  const open = () =>
    assistantHost(t, {
      config: { stateDir },
      clock: { now: () => clock.now },
      channels: { ...CHANNELS, feishu: { enabled: false } },
      assistant: { voice: { enabled: true, apiKeys: ['env:TEST_TOKEN'] }, ...assistant },
      ...options,
    })
  let f = await open()
  // 装配时的创建不计入，只看之后的动作。
  const actions = () => f.events.filter(([action]) => action !== 'create').map(([action, kind]) => `${action} ${kind}`)
  return {
    get store() {
      return f.store
    },
    get host() {
      return f.host
    },
    clock,
    stateDir,
    actions,
    call: (method, args) => f.call(method, args),
    settings: () => f.settings(),
    idle: () => f.idle(),
    change: (changes) => f.call('assistant.settings', { changes }),
    /** 关闭后在同一状态目录上重新启动。 */
    async restart() {
      await f.close()
      f = await open()
    },
  }
}

test('设置立即生效、留下前后取值、可以改回，重启后仍在', async (t) => {
  const x = await setup(t)
  const { id } = await x.change({ maxRunning: 5, 'memory.recallBudget': 'high', 'patrol.times': ['21:00', '08:30'] })
  let view = await x.settings()
  assert.equal(view.maxRunning, 5)
  assert.equal(view.memory.recallBudget, 'high')
  assert.deepEqual(view.patrol.times, ['08:30', '21:00'])
  assert.deepEqual(view.history[0].changes[0], { key: 'maxRunning', from: 3, to: 5 })
  assert.deepEqual(await x.change({ maxRunning: 5 }), { id: null }, '没有变化不留记录')
  await x.restart()
  assert.equal((await x.settings()).maxRunning, 5)

  await x.call('assistant.settings', { restore: id })
  view = await x.settings()
  assert.equal(view.maxRunning, 3)
  assert.equal(view.history.length, 2)
  // 改回基准取值后不再单独保存，以后改配置文件仍然有效
  assert.deepEqual(x.store.get('assistant-settings', 'current').values, {})
  await assert.rejects(x.call('assistant.settings', { restore: 'missing' }), { code: -32602 })
})

test('人设和规则写文件，记录只给是否自定义，恢复默认后文件不存在', async (t) => {
  const x = await setup(t)
  const file = join(x.stateDir, 'assistant', 'SOUL.md')
  await x.change({ persona: '第一版' })
  const { id } = await x.change({ persona: '第二版' })
  assert.equal((await x.settings()).persona, '第二版')
  assert.deepEqual((await x.settings()).history[0].changes, [{ key: 'persona', from: true, to: true }])
  await x.call('assistant.settings', { restore: id })
  assert.equal((await x.settings()).persona, '第一版')
  await x.change({ persona: null })
  assert.equal(existsSync(file), false)
  assert.equal((await x.settings()).personaCustom, false)
  await assert.rejects(x.change({ rules: '   ' }), { code: -32602 })
})

test('密钥、地址和不完整的连接改不了，取值不对整次拒绝', async (t) => {
  const x = await setup(t)
  for (const changes of [
    { 'brain.model.apiKey': 'env:OTHER' },
    { 'brain.model.baseUrl': 'https://example.com' },
    { 'voice.apiKey': 'env:OTHER' },
    { 'channels.wechat.token': 'x' },
    { 'channels.feishu.enabled': true },
    { __proto__x: 1 },
    { maxRunning: 0 },
    { executor: 'a b' },
    { 'patrol.times': [] },
    { 'patrol.quietHours': '25:00-09:00' },
    { 'voice.voice': 'Nobody' },
    { maxRunning: 4, stallMinutes: 'x' },
    {},
  ])
    await assert.rejects(x.change(changes), { code: -32602 }, JSON.stringify(changes))
  const view = await x.settings()
  assert.equal(view.maxRunning, 3)
  assert.equal(view.history.length, 0)
  assert.deepEqual(
    view.switches.map((s) => s.key),
    ['voice.enabled', 'channels.wechat.enabled'],
  )
  assert.doesNotMatch(JSON.stringify(view), /synthetic|env:/)
  await assert.rejects(x.host.command({ id: 'host', agentId: 'one' }, 'assistant.settings', { changes: { maxRunning: 4 } }), { code: -32004 })
})

test('渠道停用后立即断开，重新启用时重新建立；重启沿用停用', async (t) => {
  const x = await setup(t)
  await x.change({ 'channels.wechat.enabled': false })
  assert.deepEqual(x.actions(), ['close wechat'])
  assert.equal((await x.settings()).channels.find((c) => c.kind === 'wechat').state, 'stopped')
  await x.restart()
  assert.equal((await x.settings()).channels.find((c) => c.kind === 'wechat').enabled, false)
  await x.change({ 'channels.wechat.enabled': true })
  assert.deepEqual(x.actions(), ['start wechat'])
  assert.equal((await x.settings()).channels.find((c) => c.kind === 'wechat').state, 'connected')
})

test('改巡查时间不补跑今天已经过去的时点', async (t) => {
  const x = await setup(t)
  x.store.put('assistant-patrol', 'state', {
    inboxSince: new Date(x.clock.now).toISOString(),
    lastSlot: '2026-12-22T06:00:00.000Z',
    runs: [],
    escalated: {},
    reminders: {},
  })
  await x.change({ 'patrol.times': ['17:00', '22:00'] })
  assert.equal(x.store.get('assistant-patrol', 'state').lastSlot, new Date(x.clock.now).toISOString())
})

test('换模型先试跑，不行就保留原来的，成功后对话接着用新模型', async (t) => {
  const llm = await fakeLlm(({ model }) => (model === 'broken' ? { status: 404, message: 'no such model' } : { text: '好' }))
  t.after(() => llm.close())
  const x = await setup(t, { brain: null, assistant: { brain: fakeBrainConfig({ model: { api: 'openai-completions' } }) } })
  // 配置只接受 https；假模型在本机 http 上，校验之后再换地址，试跑和重建大脑都读到它。
  x.host.config.automation.assistant.brain.model.baseUrl = llm.baseUrl
  await until(async () => (await x.settings()).brain.state === 'ready')
  await assert.rejects(x.change({ 'brain.model.id': 'broken' }), (e) => e.code === -32004 && /broken/.test(e.message))
  assert.equal((await x.settings()).model, 'gemini-helium')
  await x.change({ 'brain.model.id': 'gemini-next' })
  await until(async () => {
    const { brain } = await x.settings()
    return brain.state === 'ready' && brain.model === 'gemini-next'
  })
  const probes = llm.requests.length
  await x.call('assistant.turn', { text: '你好' })
  const turn = (await x.idle()).conversation.turns.at(-1)
  assert.equal(turn.failed, undefined)
  assert.equal(turn.reply, '好')
  assert.deepEqual(
    llm.requests.slice(probes).map((r) => r.model),
    ['gemini-next'],
  )
})

test('记事新建、修改、清空到期、完成与删除，错误原样给出', async (t) => {
  const x = await setup(t)
  const { id } = await x.call('assistant.memo', { kind: 'todo', title: '交水费', due_at: '2026-12-23T18:00' })
  const find = async () => {
    const v = await x.call('assistant.view', { panel: 'todos' })
    return [...v.open, ...v.closed.items].find((todo) => todo.id === id)
  }
  assert.equal((await find()).dueAt, '2026-12-23T10:00:00.000Z')
  assert.equal(x.store.get('assistant-todos', id).createdIn, 'user')
  await x.call('assistant.memo', { kind: 'todo', id, title: '交电费', due_at: '' })
  assert.equal((await find()).title, '交电费')
  assert.equal((await find()).dueAt, undefined)
  await x.call('assistant.memo', { kind: 'todo', id, status: 'done' })
  assert.equal((await find()).status, 'done')
  await assert.rejects(x.call('assistant.memo', { kind: 'todo', id, title: '再改' }), { code: -32602, message: /已经关闭/ })
  const note = await x.call('assistant.memo', { kind: 'note', title: '出差', detail: '到周五', expires_at: '2026-12-25' })
  await x.call('assistant.memo', { kind: 'note', id: note.id, status: 'removed' })
  assert.equal((await x.call('assistant.view', { panel: 'notes' })).active.length, 0)
  await assert.rejects(x.call('assistant.memo', { kind: 'other', title: 'x' }), { code: -32602 })
})

test('定时新建、改名改时间、启停和立即运行，其他任务的内容不能改', async (t) => {
  const x = await setup(t)
  const rrule = 'DTSTART;TZID=Asia/Shanghai:20261222T080000\nRRULE:FREQ=DAILY'
  const { id } = await x.call('assistant.schedule', { op: 'save', title: '早报', rrule, text: '看看今天的安排' })
  const job = async (key = id) => (await x.call('job.list')).jobs.find((j) => j.id === key)
  assert.equal((await job()).kind, 'assistant')
  assert.equal((await job()).enabled, true)
  const weekly = 'DTSTART;TZID=Asia/Shanghai:20261222T093000\nRRULE:FREQ=WEEKLY;BYDAY=MO,FR'
  await x.call('assistant.schedule', { op: 'save', id, title: '周报', rrule: weekly, text: '汇总' })
  assert.equal((await job()).title, '周报')
  assert.equal((await job()).run.text, '汇总')
  await x.call('assistant.schedule', { op: 'disable', id })
  assert.equal((await job()).enabled, false)
  await x.call('assistant.schedule', { op: 'enable', id })
  assert.ok((await x.call('assistant.schedule', { op: 'run', id })).runId)

  const program = { id: 'disk', title: '磁盘', rrule, enabled: false, kind: 'program', run: { node: 'test', command: 'true' }, deliver: { channels: [] } }
  await x.call('job.set', { jobs: [await job(), program].map(({ nextRunAt, lastRun, ...j }) => j) })
  await x.call('assistant.schedule', { op: 'save', id: 'disk', rrule: weekly })
  assert.equal((await job('disk')).rrule, weekly)
  assert.equal((await job('disk')).run.command, 'true')
  await assert.rejects(x.call('assistant.schedule', { op: 'save', id: 'disk', text: '改内容' }), { code: -32602 })
  await assert.rejects(x.call('assistant.schedule', { op: 'save', title: '坏', rrule: 'RRULE:FREQ=YEARLY', text: 'x' }), { code: -32602 })
  await assert.rejects(x.call('assistant.schedule', { op: 'drop', id }), { code: -32602 })
})

test('网页入口只放行编辑命令的已知字段', () => {
  const ok = (method, args) => parseAssistantCommand({ method, args })
  assert.deepEqual(ok('assistant.memo', { kind: 'todo', title: 'x' }).args, { kind: 'todo', title: 'x' })
  assert.deepEqual(ok('assistant.settings', { restore: 'a' }).args, { restore: 'a' })
  for (const [method, args] of [
    ['assistant.memo', { kind: 'todo', createdIn: 'patrol' }],
    ['assistant.memo', { kind: 'todo', title: { a: 1 } }],
    ['assistant.schedule', { op: 'save', kind: 'program' }],
    ['assistant.schedule', { op: 'save', run: { command: 'x' } }],
    ['assistant.settings', { changes: [] }],
    ['assistant.settings', { changes: {}, restore: 'a' }],
    ['assistant.settings', { file: '/etc/passwd' }],
    ['job.set', { jobs: [] }],
  ])
    assert.throws(() => ok(method, args), { code: -32602 }, method + JSON.stringify(args))
})
