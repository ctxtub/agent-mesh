// provenance: synthetic — 本地隔离守护、临时密钥、模拟主会话，不连接模型。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { assistantVoicePorts as ports } from '@agent-mesh/base'
import { provide } from '@agent-mesh/host'
import { connect } from '@agent-mesh/infra/ipc'
import { parseAssistantCommand } from '@agent-mesh/sdk/console-http'
import { Store } from '@agent-mesh/store'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { AssistantVoice } from '../packages/assistant/assistant/lib/voice-bridge.js'
import { $assistantBrain } from '../packages/assistant/brain/lib/api.js'
import { createVoiceService } from '../packages/channel/voice-gemini/lib/browser.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { node, operator, rpc, tmpRoot, until } from './helpers.mjs'

const KEY = 'synthetic-live-marker-12700415'
const SPARE = 'synthetic-live-marker-spare-02'
const record = (callId) => ({
  callId,
  startedAt: new Date(0).toISOString(),
  endedAt: new Date(5000).toISOString(),
  endReason: 'hangup',
  turns: [
    { role: 'user', text: '查明天的安排' },
    { role: 'assistant', text: '好的' },
  ],
  tools: [],
  works: [],
})
const voice = { enabled: true, apiKeys: ['env:LIVE'] }
const voiceMethods = ['open', 'tool', 'board', 'record']
const denied = { code: -32004, message: 'Assistant access denied' }
function accessDenied(error) {
  assert.deepEqual(error.json(), denied)
  assert.ok(!JSON.stringify(error.json()).includes(KEY))
  return true
}
test('语音仅允许本机 operator IPC，拒绝白名单宿主和对端 operator，open 应答不落命令审计、SQLite 或记录', async (t) => {
  const keyPath = join(tmpRoot(), 'voice.env')
  writeFileSync(keyPath, `LIVE=${KEY}\nSPARE=${SPARE}\n`, { mode: 0o600 })
  const mesh = await node(t, {
    ports: [
      provide(
        $assistantBrain,
        createScriptedBrain(async () => ({ content: '收到', toolCalls: [] })),
      ),
    ],
    config: {
      automation: {
        enabled: true,
        assistant: { enabled: true, brain: fakeBrainConfig(), voice: { ...voice, apiKeys: [`envfile:${keyPath}#LIVE`, `envfile:${keyPath}#SPARE`] } },
      },
    },
  })
  const client = await connect(mesh.socket, { role: 'operator', token: mesh.adminToken })
  t.after(() => client.close())
  const command = (method, args = {}) => client.request('command', { method: 'assistant.voice.' + method, args })
  const settings = async () => await mesh.host.command(operator, 'assistant.view', { panel: 'settings' })
  const host = { agentId: 'one', deliveryMode: 'manual-inbox' }
  for (const method of voiceMethods) {
    const name = 'assistant.voice.' + method
    assert.throws(() => parseAssistantCommand({ method: name, args: {} }))
    await assert.rejects(mesh.host.command(host, name, {}), accessDenied)
    for (const bad of [{ ...host, executionId: 'exec' }, { ...host, parentTaskId: 'parent' }, { ...host, agentId: 'two' }, {}])
      await assert.rejects(mesh.host.command(bad, name, {}), { code: -32004 })
    // 对端即使持有配对令牌，也不能把只限主节点本机的命令转进来。
    const { data } = await rpc(mesh, null, 'mesh.command.forward', { method: name, args: {} })
    assert.deepEqual(data.error, { code: -32602, message: 'Invalid forwarded command' })
    assert.ok(!('result' in data))
    assert.ok(!JSON.stringify(data).includes(KEY))
  }
  const opened = await command('open')
  const { callId } = opened
  assert.deepEqual(opened.apiKeys, [KEY, SPARE])
  assert.match(opened.instructions, /任务摘要[\s\S]*待办与便签/)
  const panel = await settings()
  assert.deepEqual(panel.voice, { enabled: true, model: 'gemini-live-1', voice: 'Aoede', bargeIn: 'auto', hasApiKey: true, inCall: true })
  assert.doesNotMatch(JSON.stringify(panel), /synthetic-live-marker|voice\.env/)
  assert.deepEqual(
    opened.tools.map((t) => t.name).sort(),
    panel.tools
      .filter((t) => t.origins.includes('user') && t.name !== 'decision_show')
      .map((t) => t.name)
      .sort(),
  )
  await assert.rejects(command('open'), { code: -32004 })
  await assert.rejects(command('board', { callId: 'v-aaaaaaaaaa' }), { code: -32004 })
  await assert.rejects(mesh.host.command(host, 'assistant.voice.board', { callId }), accessDenied)
  assert.deepEqual(await command('board', { callId }), { works: [] })
  const tool = (name, args = {}) => command('tool', { callId, name, args })
  assert.equal((await tool('work_list')).summary, '查看任务清单')
  assert.deepEqual((await tool('schedule_list')).result, [])
  for (const name of ['stay_quiet', 'work_propose', 'wechat_send_file']) await assert.rejects(tool(name), { code: -32602 })
  const file = join(mesh.config.stateDir, 'assistant', 'voice', callId + '.json')
  await command('record', { ...record(callId), endedAt: null })
  assert.equal(JSON.parse(readFileSync(file)).delivered, false)
  assert.equal((await settings()).voice.inCall, true)
  await command('record', { ...record(callId), apiKeys: [KEY], delivered: true })
  await until(() => JSON.parse(readFileSync(file)).delivered)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal((await settings()).voice.inCall, false)
  const turns = (await mesh.host.command(operator, 'assistant.view', {})).conversation.turns
  assert.equal(turns.at(-1).origin, 'backflow')
  assert.equal(turns.at(-1).input, undefined)
  assert.deepEqual(turns.at(-1).card, { title: '通话记录', items: [] })
  assert.match(mesh.store.get('assistant-conversations', 'main').turns.at(-1).input, /通话记录.*用户原话[\s\S]*用户：查明天的安排/)
  const next = await command('open')
  assert.match(next.instructions, /用户（语音）：查明天的安排/)
  await command('record', { ...record(next.callId), turns: [] })
  const audit = mesh.store.all('diagnostics').filter((r) => r.method === 'assistant.voice.open')
  assert.ok(audit.length >= 3)
  for (const r of audit) assert.deepEqual(Object.keys(r).sort(), ['at', 'by', 'key', 'kind', 'method'])
  for (const key of [KEY, SPARE]) {
    assert.ok(!JSON.stringify(mesh.store.all('diagnostics')).includes(key))
    for (const path of [file, mesh.config.db, mesh.config.db + '-wal']) if (existsSync(path)) assert.ok(!readFileSync(path).includes(key))
  }
})
test('从节点在转发前拒绝所有语音命令，普通助理查询仍能转发', async (t) => {
  const main = await node(t, {
    config: {
      nodeId: 'main',
      alias: 'main',
      topology: { primary: 'main' },
      automation: { enabled: true, assistant: { enabled: true, brain: fakeBrainConfig() } },
    },
  })
  const edge = await node(t, {
    config: {
      nodeId: 'edge',
      alias: 'edge',
      topology: { primary: 'main' },
      peers: { main: { alias: 'main', baseUrl: main.http.url, secretEnv: 'TEST_TOKEN' } },
    },
  })
  const view = await edge.host.command(operator, 'assistant.view', {}) // edge 未开助理，能返回视图即转发到了 main
  assert.ok(view.conversation)
  for (const method of voiceMethods)
    await assert.rejects(edge.host.command(operator, 'assistant.voice.' + method, {}), {
      code: -32004,
      message: 'This command only runs on the primary node itself',
    })
  // 语音命令没有到达主节点；只读的 assistant.view 不写诊断。
  assert.deepEqual(
    main.store.all('diagnostics').filter((r) => r.kind === 'assistant.command'),
    [],
  )
})
test('投递失败保留未投递记录，重启后补投、允许静默，重复恢复按通话编号去重', async (t) => {
  const stateDir = tmpRoot(),
    store = new Store(':memory:'),
    dir = join(stateDir, 'assistant', 'voice')
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), voice } }, { role: 'primary' }).assistant
  const logs = [],
    calls = []
  const a = new Assistant({
    stateDir,
    ...recordPorts(store),
    config,
    signal: new AbortController().signal,
    now: () => 1000,
    report: (e) => logs.push(e),
    brain: createScriptedBrain(async (messages, tools) => {
      calls.push(tools.map((t) => t.function.name))
      return calls.length === 1
        ? { content: '', toolCalls: [{ id: 'q', type: 'function', function: { name: 'stay_quiet', arguments: '{"reason":"已在通话中答复"}' } }] }
        : { content: '', toolCalls: [] }
    }),
  })
  const bridge = new AssistantVoice(a, ports, { LIVE: KEY })
  t.after(async () => {
    bridge.close()
    await a.close()
    store.close()
  })
  const { callId } = await bridge.command('assistant.voice.open', {}, 'operator')
  const run = a.run.bind(a)
  a.run = async () => {
    throw Error('synthetic failure')
  }
  await bridge.command('assistant.voice.record', record(callId), 'operator')
  await a.idle()
  assert.equal(logs.length, 1)
  assert.equal(ports.listUndeliveredCalls(dir).length, 1)
  a.run = run
  bridge.close()
  const restarted = new AssistantVoice(a, ports, { LIVE: KEY })
  t.after(() => restarted.close())
  restarted.start()
  await a.idle()
  assert.ok(calls[0].includes('stay_quiet') && !calls[0].includes('work_create'))
  assert.equal(a.history().turns[0].quiet, true)
  assert.equal(ports.readCallRecord(dir, callId).delivered, true)
  ports.writeCallRecord(dir, { ...record(callId), delivered: false })
  restarted.start()
  await a.idle()
  assert.equal(a.history().turns.length, 1)
  assert.deepEqual(ports.listUndeliveredCalls(dir), [])
})

test('用户派活进入关注集，台账包含等待决定和完成结果，控制台失联后回收并补投最后一轮', async (t) => {
  let now = 1000
  const timers = new Map()
  const store = new Store(':memory:'),
    stateDir = tmpRoot()
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), voice } }, { role: 'primary' }).assistant
  const a = new Assistant({
    stateDir,
    ...recordPorts(store),
    config,
    signal: new AbortController().signal,
    now: () => now,
    timers: {
      set(fn, ms) {
        timers.set(fn, ms)
        return fn
      },
      clear(fn) {
        timers.delete(fn)
      },
    },
    report: assert.fail,
    brain: createScriptedBrain(async () => ({ content: '收到', toolCalls: [] })),
    send: async () => ({ delegationRef: 'delegation:synthetic', conversation: 'synthetic', disposition: 'pending' }),
  })
  const bridge = new AssistantVoice(a, ports, { LIVE: KEY })
  t.after(async () => {
    bridge.close()
    await a.close()
    store.close()
  })
  const command = (method, args = {}) => bridge.command('assistant.voice.' + method, args, 'operator')
  const results = await Promise.allSettled([command('open'), command('open')])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const { callId } = results.find((r) => r.status === 'fulfilled').value
  const { result } = await command('tool', { callId, name: 'work_create', args: { title: '合成任务', brief: '合成检查', acceptance: '查全部日历' } })
  const work = a.ledger.work(result.id)
  assert.equal(work.origin, 'user')
  const view = async () => (await command('board', { callId })).works[0]
  assert.equal((await view()).status, 'running')
  assert.equal((await view()).acceptance, '查全部日历')
  store.put('assistant-works', work.id, { ...work, supplemented: false })
  assert.equal((await view()).acceptance, undefined, '用户续派后不再按最初的要求核对')
  store.put('assistant-works', work.id, work)
  store.put('assistant-actions', 'a-1', { id: 'a-1', workId: work.id, kind: 'approval', questions: [{ id: 'q', prompt: '同意吗', kind: 'approval' }] })
  assert.equal((await view()).pendingAction.question, '同意吗')
  store.del('assistant-actions', 'a-1')
  a.ledger.finish(work, 'done', '结果'.repeat(1000))
  const [done] = (await view()).results
  assert.ok(done.truncated && done.notify)
  assert.equal(done.outcome, 'completed')
  await command('record', { ...record(callId), endedAt: null })
  assert.equal(bridge.settings().inCall, true)
  assert.equal(timers.size, 1)
  now += 60001
  for (const fn of [...timers.keys()]) fn()
  await a.idle()
  assert.equal(bridge.settings().inCall, false)
  assert.equal(a.history().turns[0].id, callId)
  await assert.rejects(command('board', { callId }), { code: -32004 })
})

test('语音查天气：下发完整派单提示与工具，work_create 以用户来源派 auto，结果经台账轮询回流通话', async (t) => {
  let now = 1_000_000
  let timerId = 0
  const timers = new Map()
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const clock = {
    now: () => now,
    setInterval(fn, ms) {
      const h = ++timerId
      timers.set(h, { fn, ms, next: now + ms, every: true })
      return h
    },
    setTimeout(fn, ms) {
      const h = ++timerId
      timers.set(h, { fn, ms, next: now + ms, every: false })
      return h
    },
    clearInterval(h) {
      timers.delete(h)
    },
    clearTimeout(h) {
      timers.delete(h)
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.next <= target).sort((a, b) => a[1].next - b[1].next)[0]
        if (!due) break
        const [h, x] = due
        now = Math.max(now, x.next)
        if (x.every) x.next += x.ms
        else timers.delete(h)
        x.fn()
        await settle()
      }
      now = target
    },
  }
  const store = new Store(':memory:'),
    stateDir = tmpRoot()
  const config = validateAutomation(
    { enabled: true, assistant: { enabled: true, executor: 'auto', maxRunning: 5, brain: fakeBrainConfig(), voice } },
    { role: 'primary' },
  ).assistant
  const sent = []
  const a = new Assistant({
    stateDir,
    ...recordPorts(store),
    config,
    signal: new AbortController().signal,
    now: clock.now,
    timers: { set: (fn, ms) => clock.setTimeout(fn, ms), clear: (h) => clock.clearTimeout(h) },
    report: assert.fail,
    brain: createScriptedBrain(async () => ({
      content: '',
      toolCalls: [{ id: 'q', type: 'function', function: { name: 'stay_quiet', arguments: '{"reason":"已在通话中答复"}' } }],
    })),
    agents: async () => [
      { id: 'cloud/coder', node: 'cloud', host: 'acp', online: true },
      { id: 'cloud/antigravity', node: 'cloud', host: 'antigravity', online: true },
    ],
    send: async (args) => {
      sent.push(args)
      return { delegationRef: `delegation:weather-${sent.length}`, conversation: `conv-${sent.length}`, disposition: 'pending' }
    },
    get: async () => ({ delegationRef: 'delegation:weather-1', conversation: 'conv-1', disposition: 'completed' }),
  })
  const bridge = new AssistantVoice(a, ports, { LIVE: KEY })
  const upstreams = []
  class FakeUpstream {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closedWith = null
      upstreams.push(this)
    }
    send(text) {
      this.sent.push(JSON.parse(text))
    }
    close(code, reason) {
      this.closedWith = { code, reason }
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    recv(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) })
    }
  }
  class FakeBrowser {
    constructor() {
      this.handlers = {}
      this.frames = []
      this.readyState = 1
    }
    on(ev, fn) {
      ;(this.handlers[ev] ??= []).push(fn)
    }
    emit(ev, ...args) {
      for (const fn of this.handlers[ev] ?? []) fn(...args)
    }
    send(text) {
      this.frames.push(JSON.parse(text))
    }
    close() {
      this.readyState = 3
      this.emit('close')
    }
    say(obj) {
      this.emit('message', Buffer.from(JSON.stringify(obj)))
    }
  }
  const voiceService = createVoiceService({
    WebSocket: FakeUpstream,
    open: () => bridge.command('assistant.voice.open', {}, 'operator'),
    tool: (callId, name, args) => bridge.command('assistant.voice.tool', { callId, name, args }, 'operator'),
    board: (callId) => bridge.command('assistant.voice.board', { callId }, 'operator'),
    record: (rec) => bridge.command('assistant.voice.record', rec, 'operator'),
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  t.after(async () => {
    await voiceService.dispose()
    bridge.close()
    await a.close()
    store.close()
  })

  const browser = new FakeBrowser()
  voiceService.attach(browser)
  browser.say({ type: 'start' })
  await until(() => upstreams.length > 0)
  const up = upstreams.at(-1)
  up.open()
  await settle()

  // 1. 首帧 setup 含完整派单提示与工具声明
  const setup = up.sent[0].setup
  const prompt = setup.systemInstruction.parts[0].text
  for (const kw of ['查资料', '上网', '查天气', 'work_create', '自动调度', 'agents_list']) assert.ok(prompt.includes(kw), `missing prompt keyword: ${kw}`)
  assert.ok(!prompt.includes('只用本轮提供的工具'))
  const decls = new Map(setup.tools[0].functionDeclarations.map((d) => [d.name, d]))
  const wc = decls.get('work_create')
  assert.ok(wc)
  assert.match(wc.description, /上网.*查天气|查天气/)
  assert.match(wc.description, /点名执行方/)
  assert.ok(wc.parameters.properties.title.description)
  assert.ok(wc.parameters.properties.brief.description)
  assert.ok(wc.parameters.properties.target.description)
  const al = decls.get('agents_list')
  assert.ok(al)
  assert.match(al.description, /联网/)
  assert.match(al.description, /work_create/)

  up.recv({ setupComplete: {} })
  await settle()

  // 2. 模拟用户说「查一下天气」，模型派单 work_create（留空 target 走 auto）
  up.recv({ inputTranscription: { text: '查一下天气' } })
  up.recv({ outputTranscription: { text: '我帮你派去查一下' }, serverContent: { turnComplete: true } })
  up.recv({ toolCall: { functionCalls: [{ id: 'call-weather', name: 'work_create', args: { title: '查天气', brief: '查一下今天北京的天气和气温' } }] } })
  await settle()

  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'auto')
  const [work] = a.ledger.all()
  assert.equal(work.origin, 'user')
  assert.equal(work.title, '查天气')
  const toolResp = up.sent.find((f) => f.toolResponse?.functionResponses?.[0]?.id === 'call-weather')
  assert.equal(toolResp.toolResponse.functionResponses[0].response.result, `已创建并派发任务 ${work.id}`)
  assert.ok(browser.frames.some((f) => f.type === 'tool' && f.name === 'work_create' && f.summary === '派出：查天气'))
  assert.ok(browser.frames.some((f) => f.type === 'tasks' && f.running === 1))

  // 2b. 语音模型误传 target: "" 或 "auto" 也能正常走自动调度，非法目标仍拒绝不改派
  up.recv({
    toolCall: {
      functionCalls: [
        { id: 'call-empty', name: 'work_create', args: { title: '空目标查天气', brief: '查上海天气', target: '' } },
        { id: 'call-auto', name: 'work_create', args: { title: '自动查天气', brief: '查深圳天气', target: 'auto' } },
        { id: 'call-bad', name: 'work_create', args: { title: '非法目标', brief: '不该派出', target: 'not-a-ref' } },
      ],
    },
  })
  await settle()
  assert.equal(sent.length, 3)
  assert.equal(sent[1].to, 'auto')
  assert.equal(sent[2].to, 'auto')
  const badResp = up.sent.find((f) => f.toolResponse?.functionResponses?.[0]?.id === 'call-bad')
  assert.match(badResp.toolResponse.functionResponses[0].response.result, /目标格式无效/)

  // 3. 后台执行完成后，台账轮询把结果以 [系统提示] 回流到通话上游
  const weatherResult = '今天北京晴，最高 26 度，最低 18 度，微风。'
  a.ledger.finish(work, 'done', weatherResult)
  await clock.advance(4000)
  const noteFrame = up.sent.find((f) => typeof f.realtimeInput?.text === 'string' && f.realtimeInput.text.includes('任务「查天气」有结果了'))
  assert.ok(noteFrame, '结果应回流到语音上游')
  assert.ok(noteFrame.realtimeInput.text.includes(weatherResult))

  // 3b. 超长结果截断时自动经 work_read 取全文再回流
  const longWork = a.ledger.all().find((w) => w.title === '空目标查天气')
  const longBody = `上海多云，${'细节'.repeat(700)}尾部实测温度24度。`
  a.ledger.finish(longWork, 'done', longBody)
  await clock.advance(4000)
  const longNote = up.sent.find((f) => typeof f.realtimeInput?.text === 'string' && f.realtimeInput.text.includes('任务「空目标查天气」有结果了'))
  assert.ok(longNote)
  assert.ok(longNote.realtimeInput.text.includes('尾部实测温度24度。'))

  browser.say({ type: 'hangup' })
  await settle()
})

test('通话中单题审批作为紧急提示，只有和本人原话一致才答复，且只答一次', async (t) => {
  const store = new Store(':memory:'),
    inputs = []
  const config = validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), voice } }, { role: 'primary' }).assistant
  const a = new Assistant({
    stateDir: tmpRoot(),
    ...recordPorts(store),
    config,
    signal: new AbortController().signal,
    now: Date.now,
    report: assert.fail,
    brain: createScriptedBrain(async () => ({ content: '收到', toolCalls: [] })),
    send: async () => ({
      delegationRef: 'delegation:voice',
      conversation: 'voice',
      disposition: 'input-required',
      task: {
        id: 'v',
        status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-12-18T01:00:00Z' },
        metadata: { mesh: { questions: [{ id: 'q', kind: 'approval', prompt: '是否发布' }] } },
      },
    }),
    input: async (...args) => {
      inputs.push(args)
      return { disposition: 'pending' }
    },
  })
  const bridge = new AssistantVoice(a, ports, { LIVE: KEY })
  t.after(async () => {
    bridge.close()
    await a.close()
    store.close()
  })
  const cmd = (method, args = {}) => bridge.command('assistant.voice.' + method, args, 'operator')
  const { callId, tools } = await cmd('open')
  assert.ok(tools.some((t) => t.name === 'decision_answer'))
  await a.ledger.dispatch('发布', '测试')
  const card = (await cmd('board', { callId })).works[0].pendingAction
  assert.equal(card.kind, 'approval')
  const quote = '按刚才说的继续吧'
  const answer = (voiceEvidence) =>
    cmd('tool', { callId, name: 'decision_answer', args: { code: card.actionId.slice(0, 10), quote, choices: ['同意'], voiceEvidence } })
  assert.ok((await answer('等一下')).result.error)
  assert.equal(inputs.length, 0)
  assert.equal((await answer(quote)).result.ok, true)
  assert.match((await answer(quote)).result.error, /已处理/)
  assert.equal(inputs.length, 1)
})
