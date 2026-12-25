// provenance: synthetic — 脚本化大脑与手写时钟；验证在途轮次、停止、标题、附件、复查、巡查直办和设备中转。
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { channelDeclarations, assistantVoicePorts as ports } from '@agent-mesh/base'
import { MeshError } from '@agent-mesh/kernel/errors'
import { Store } from '@agent-mesh/store'
import { rules } from '../packages/assistant/assistant/lib/defaults/rules.js'
import { AssistantUploads, UPLOAD_CHUNK_BYTES, UPLOAD_MAX_BYTES } from '../packages/assistant/assistant/lib/io/files.js'
import { parseRecheck } from '../packages/assistant/assistant/lib/recheck.js'
import { Assistant } from '../packages/assistant/assistant/lib/service.js'
import { AssistantVoice } from '../packages/assistant/assistant/lib/voice-bridge.js'
import { validateAutomation } from './config.mjs'
import { recordPorts } from './helpers/record-ports.mjs'
import { createScriptedBrain, fakeBrainConfig } from './helpers/scripted-brain.mjs'
import { tmpRoot } from './helpers.mjs'

const call = (name, args = {}) => ({ content: '', toolCalls: [{ id: 'one', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const say = (content) => ({ content, toolCalls: [] })
const at = (hm) => Date.parse(`2026-12-22T${hm}:00+08:00`)

function fixture(t, { assistant = {}, extra = {} } = {}) {
  const store = new Store(':memory:')
  const stateDir = tmpRoot()
  const clock = { now: at('10:00') }
  const errors = [],
    sent = [],
    seen = [],
    replies = [],
    outbound = [],
    notified = []
  const media = join(stateDir, 'assistant', 'media')
  const brain = createScriptedBrain(async (messages, tools) => {
    seen.push({ messages: structuredClone(messages), names: tools.map((x) => x.function.name) })
    const next = replies.shift()
    if (next instanceof Error) throw next
    return (await next) ?? say('好的')
  })
  const uploads = new AssistantUploads(stateDir, () => clock.now)
  const a = new Assistant({
    ...recordPorts(store),
    stateDir,
    brain,
    uploads,
    media: { node: 'cloud', dir: media, outbox: () => join(media, 'outbox', '2026-12-22') },
    signal: new AbortController().signal,
    now: () => clock.now,
    report: (e) => errors.push(e),
    config: validateAutomation({ enabled: true, assistant: { enabled: true, brain: fakeBrainConfig(), ...assistant } }, { role: 'primary' }).assistant,
    declarations: channelDeclarations,
    channels: { get: () => ({ send: async (to, text) => outbound.push({ to, text }) }), statuses: () => [] },
    speak: async (n) => (notified.push(n), { feishu: 'sent' }),
    send: async (args) => {
      sent.push(args)
      return {
        delegationRef: `delegation:d${sent.length}`,
        conversation: `c${sent.length}`,
        target: { nodeId: 'laptop', agentId: 'codex' },
        disposition: 'pending',
      }
    },
    get: async () => ({ disposition: 'pending' }),
    steps: async () => ({ steps: [] }),
    ack() {},
    ...extra,
  })
  t.after(async () => {
    await a.close()
    store.close()
  })
  const done = (id, text, state = 'TASK_STATE_COMPLETED') => {
    const w = a.ledger.work(id)
    a.ledger.observe(w, {
      delegationRef: w.delegationRef,
      disposition: state === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed',
      task: { id: 't', status: { state }, artifacts: [{ parts: [{ text }] }] },
    })
  }
  return { a, store, stateDir, clock, errors, sent, seen, replies, outbound, notified, uploads, media, brain, done, conv: () => a.view().conversation }
}
/** 回合开始等模型时返回，不靠睡眠。 */
function hold(f) {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const original = f.brain.turn
  f.brain.turn = async (args) => {
    f.brain.turn = original
    f.last = args
    started.resolve()
    args.signal.addEventListener('abort', () => gate.reject(new Error('aborted')), { once: true })
    return gate.promise
  }
  return { gate, started: started.promise }
}

test('规则与人设：无文件用内置默认，自定义优先，删除后恢复，空文件算自定义', async (t) => {
  const f = fixture(t)
  await f.a.ready
  assert.deepEqual(readdirSync(join(f.stateDir, 'assistant')), [])
  assert.deepEqual(await f.a.settings('rules'), { text: rules, custom: false })
  writeFileSync(f.a.path('rules'), '自定义规则')
  assert.deepEqual(await f.a.settings('rules'), { text: '自定义规则', custom: true })
  f.a.turn('你好')
  await f.a.idle()
  assert.match(f.seen[0].messages[0].content, /自定义规则/)
  writeFileSync(f.a.path('rules'), '')
  assert.deepEqual(await f.a.settings('rules'), { text: '', custom: true })
  rmSync(f.a.path('rules'))
  const panel = await f.a.view({ panel: 'settings' })
  assert.deepEqual([panel.rulesCustom, panel.personaCustom, panel.rules], [false, false, rules])
})

test('在途轮次按顺序可见，带渠道名和逐步回复，写入历史后移除', async (t) => {
  const f = fixture(t)
  const { gate, started } = hold(f)
  const first = f.a.turn('第一条')
  const second = f.a.turn({ text: '第二条', channel: { kind: 'wechat', ref: 'owner' } })
  await started
  f.last.onPartial('正在')
  assert.deepEqual(f.conv().active, [
    { id: first.turnId, input: '第一条', at: f.clock.now, state: 'running', partial: '正在' },
    { id: second.turnId, input: '第二条', at: f.clock.now, state: 'queued', channel: { kind: 'wechat', ref: 'owner' }, channelName: '微信' },
  ])
  assert.equal('active' in f.a.view({ since: 1 }).conversation, false)
  gate.resolve('完成')
  await f.a.idle()
  f.last.onPartial('迟到的增量')
  assert.deepEqual(f.conv().active, [])
  assert.deepEqual(
    f.conv().turns.map((v) => [v.id, v.input, v.reply]),
    [
      [first.turnId, '第一条', '完成'],
      [second.turnId, '第二条', '好的'],
    ],
  )
})

test('模型失败也从在途移除，并留在历史里', async (t) => {
  const f = fixture(t)
  f.replies.push(new Error('上游故障'))
  f.a.turn('问题')
  await f.a.idle()
  assert.deepEqual(f.conv().active, [])
  assert.equal(f.conv().turns[0].failed, true)
  assert.equal(f.a.history().failures, 1)
})

test('停止处理中的轮次只影响这一条，渠道收到已停止，失败计数不变', async (t) => {
  const f = fixture(t)
  const { started } = hold(f)
  const one = f.a.turn({ text: '写长文', channel: { kind: 'wechat', ref: 'owner' } })
  const two = f.a.turn('下一条')
  await started
  assert.deepEqual(f.a.stopTurn('nope'), { stopped: false })
  assert.deepEqual(f.a.stopTurn(one.turnId), { stopped: true })
  assert.deepEqual(f.a.stopTurn(one.turnId), { stopped: false })
  await f.a.idle()
  const turns = f.conv().turns
  assert.deepEqual(
    turns.map((v) => [v.id, v.reply, v.stopped]),
    [
      [one.turnId, '已停止。', true],
      [two.turnId, '好的', undefined],
    ],
  )
  assert.equal(f.outbound[0].text, '已停止。')
  assert.equal(f.a.history().failures, 0)
  assert.deepEqual(f.errors, [])
  assert.deepEqual(f.a.stopTurn(one.turnId), { stopped: false })
})

test('停止排队中的轮次不调用模型，历史保持先后顺序', async (t) => {
  const f = fixture(t)
  const { gate, started } = hold(f)
  f.a.turn('甲')
  const queued = f.a.turn('乙')
  await started
  assert.deepEqual(f.a.stopTurn(queued.turnId), { stopped: true })
  assert.equal(f.conv().active[1].state, 'stopped')
  gate.resolve('甲的回复')
  await f.a.idle()
  assert.equal(f.seen.length, 0)
  assert.deepEqual(
    f.conv().turns.map((v) => [v.input, v.reply]),
    [
      ['甲', '甲的回复'],
      ['乙', '已停止。'],
    ],
  )
})

test('派单后停止如实说明任务照旧；停止与完成同时发生只落一条', async (t) => {
  const f = fixture(t)
  const gate = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  f.replies.push(call('work_create', { title: '查磁盘', brief: '看空间' }))
  f.replies.push({
    then: (ok) => {
      waiting.resolve()
      gate.promise.then(ok)
    },
  })
  const { turnId } = f.a.turn('查磁盘')
  await waiting.promise
  assert.deepEqual(f.a.stopTurn(turnId), { stopped: true })
  gate.resolve(say('模型同时答完'))
  await f.a.idle()
  assert.equal(f.sent.length, 1)
  const turns = f.conv().turns
  assert.equal(turns.length, 1)
  assert.equal(turns[0].reply, '已停止。任务已派发，可继续查看进度。')
  assert.equal(f.a.ledger.all()[0].state, 'running')
})

test('后台轮次只给标题和条目，不露内部提示词', async (t) => {
  const f = fixture(t)
  f.store.put('automation-notices', 'n1', {
    id: 'n1',
    source: '日报',
    urgency: 'normal',
    channels: { inbox: 'sent' },
    title: '今日新闻',
    text: '长'.repeat(300),
    created: new Date(f.clock.now).toISOString(),
  })
  await f.a.tick()
  await f.a.idle()
  f.a.schedule({ jobId: 'j', title: '喝水提醒', text: '提醒喝水', runId: 'r' })
  await f.a.idle()
  await f.a.run({ id: 'b1', input: '进展', items: [{ workId: 'w', title: '任务甲', text: '完成', eventId: 'e' }] })
  const h = f.a.history()
  h.turns.push({ id: 'old', origin: 'patrol', at: 1, input: '<patrol>旧记录</patrol>', reply: '旧回复', quiet: false })
  f.a.save(h)
  const view = f.a.view()
  assert.deepEqual(
    view.conversation.turns.map((v) => v.card),
    [
      { title: '巡查', items: [{ title: '今日新闻', text: '长'.repeat(200) }] },
      { title: '定时任务', items: [{ title: '喝水提醒', text: '' }] },
      { title: '任务进展', items: [{ workId: 'w', title: '任务甲', text: '完成' }] },
      { title: '巡查', items: [] },
    ],
  )
  assert.doesNotMatch(JSON.stringify(view), /<patrol|<schedule/)
  assert.match(f.seen[0].messages[1].content, /<patrol>/)
})

test('任务先按结果筛选再分页，已失败与已取消分开计数', async (t) => {
  const f = fixture(t)
  for (let i = 0; i < 25; i++)
    f.store.put('assistant-works', `w${i}`, {
      id: `w${i}`,
      title: `${i}`,
      brief: '',
      state: i % 5 ? 'done' : i % 2 ? 'canceled' : 'failed',
      createdAt: i,
      updatedAt: i,
      timeline: [],
      events: [],
    })
  const page = (outcome, n) => f.a.view({ page: n, outcome }).board.done
  assert.deepEqual(page('failed').counts, { done: 20, failed: 3, canceled: 2 })
  assert.ok(page('failed').items.every((w) => w.state === 'failed'))
  assert.ok(page('canceled').items.every((w) => w.state === 'canceled'))
  assert.deepEqual([page('failed').total, page('canceled').total, page(undefined).total], [3, 2, 25])
  assert.deepEqual([page('done', 2).items.length, page('done').pages, page('done').total], [10, 2, 20])
  assert.throws(() => f.a.view({ outcome: 'other' }), /无效的任务分类/)
})

test('附件：分块、重发、只有附件、公开视图不露路径，正文与附件分开保存', async (t) => {
  const f = fixture(t)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300_000, 7)])
  const part = (offset, end) => ({ offset, data: png.subarray(offset, end).toString('base64') })
  const first = f.uploads.chunk({ name: '../../etc/截图', size: png.length, ...part(0, 200_000) })
  assert.equal(first.received, 200_000)
  assert.throws(() => f.uploads.resolve([first.id]), /已过期/)
  assert.deepEqual(f.uploads.chunk({ uploadId: first.id, ...part(0, 200_000) }), first)
  assert.throws(() => f.uploads.chunk({ uploadId: first.id, ...part(250_000, 260_000) }), /顺序不对/)
  const last = f.uploads.chunk({ uploadId: first.id, ...part(200_000) })
  assert.deepEqual(last, { id: first.id, received: png.length, name: '截图.png', size: png.length, image: true })
  assert.deepEqual(f.uploads.chunk({ uploadId: first.id, ...part(200_000) }), last)
  const [file] = f.uploads.resolve([first.id])
  assert.ok(file.path.startsWith(join(f.media, 'web', '2026-12-22') + '/'))
  assert.deepEqual(readFileSync(file.path), png)
  assert.equal(statSync(file.path).mode & 0o777, 0o600)
  assert.equal(statSync(join(f.media, 'web', '2026-12-22')).mode & 0o777, 0o700)

  f.a.turn({ text: '', attachments: [first.id] })
  await f.a.idle()
  assert.ok(f.seen[0].messages[1].content.endsWith(`[图片] ${file.path}`))
  const turn = f.conv().turns[0]
  assert.deepEqual([turn.input, turn.files], ['', [{ id: first.id, kind: 'image', name: '截图.png', size: png.length }]])
  assert.doesNotMatch(JSON.stringify(f.a.view()), /assistant\/media/)
  assert.throws(() => f.a.turn({ text: '看图', attachments: ['forged'] }), /已过期/)
  assert.throws(() => f.a.turn({ text: '看图', attachments: Array(7).fill(first.id) }), /无效的附件/)
  assert.equal(f.conv().turns.length, 1)
})

test('用户轮次的图片交给大脑，网页附件和渠道消息同一处；接上历史时带最近一次的图，后台轮次不带', async (t) => {
  const f = fixture(t)
  const asked = []
  const { turn } = f.brain
  f.brain.turn = (args) => {
    asked.push([args.images, args.recoveryImages, args.input.split('\n\n').at(-1)])
    return turn(args)
  }
  const data = Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64')
  const web = f.uploads.chunk({ name: 'a.png', size: 8, offset: 0, data })
  const doc = f.uploads.chunk({ name: 'b.txt', size: 8, offset: 0, data: Buffer.from('12345678').toString('base64') })
  const [image, text] = f.uploads.resolve([web.id, doc.id])
  f.a.turn({ text: '看看', attachments: [web.id, doc.id] })
  const channel = { kind: 'feishu', ref: 'chat', messageId: 'm1' }
  const shot = '/state/assistant/media/feishu/2026-12-22/m1-image.png'
  f.a.fromChannel({ text: `这个呢\n[图片] ${shot}`, files: [{ kind: 'image', name: '图片.png', path: shot }], channel })
  f.a.turn('边上是什么')
  f.a.schedule({ jobId: 'j', title: '提醒', runId: 'r', text: '到点了' })
  await f.a.idle()
  assert.deepEqual(asked.slice(0, 3), [
    [[image.path], [], `看看\n[图片] ${image.path}\n[文件] b.txt ${text.path}`],
    [[shot], [image.path], `这个呢\n[图片] ${shot}`],
    [[], [shot], '边上是什么'],
  ])
  assert.deepEqual(asked[3].slice(0, 2), [undefined, undefined])
  for (const files of ['a.png', ['a.png'], [{ kind: 'image', name: 'a', path: 'a.png' }]])
    assert.throws(() => f.a.fromChannel({ text: '看', files, channel }), /无效的附件/)
})

test('失败轮次的图片不再带进新会话；大脑说得清原因时照实告诉用户', async (t) => {
  const f = fixture(t)
  const channel = { kind: 'feishu', ref: 'chat', messageId: 'm1' }
  const shots = ['/state/a.png', '/state/b.png']
  const picture = (path) => ({ kind: 'image', name: '图片.png', path })
  const explain = '模型的内容审核拦下了这条消息，没有给出回答。'
  const recovery = []
  const { turn } = f.brain
  f.brain.turn = (args) => {
    recovery.push(args.recoveryImages)
    if (args.images[0] === shots[1]) throw Object.assign(new Error('Provider stopped with: SAFETY'), { explain })
    return turn(args)
  }
  f.a.fromChannel({ text: '一', files: [picture(shots[0])], channel })
  f.a.fromChannel({ text: '二', files: [picture(shots[1])], channel })
  f.a.turn('三')
  await f.a.idle()
  assert.deepEqual(recovery, [[], [shots[0]], [shots[0]]])
  const { failed, reply } = f.conv().turns[1]
  assert.equal(failed, true)
  assert.ok(reply.startsWith(explain))
  assert.doesNotMatch(reply, /本轮处理失败/)
})

test('附件上限、空文件、未传完的过期清理', (t) => {
  const f = fixture(t)
  const data = Buffer.from('a').toString('base64')
  assert.throws(() => f.uploads.chunk({ name: 'a', size: UPLOAD_MAX_BYTES + 1, offset: 0, data }), /30 MB/)
  assert.throws(() => f.uploads.chunk({ name: 'a', size: 0, offset: 0, data }), /空的/)
  assert.throws(() => f.uploads.chunk({ name: 'a', size: 9, offset: 0, data: 'A'.repeat(UPLOAD_CHUNK_BYTES * 2) }))
  assert.throws(() => f.uploads.chunk({ name: 'a', size: 9, offset: 0, data: '../..' }), /分块/)
  const open = Array.from({ length: 6 }, () => f.uploads.chunk({ name: 'a', size: 9, offset: 0, data }))
  assert.throws(() => f.uploads.chunk({ name: 'a', size: 9, offset: 0, data }), /太多/)
  f.clock.now += 600_001
  assert.throws(() => f.uploads.chunk({ uploadId: open[0].id, offset: 1, data }), /已过期/)
  assert.deepEqual(readdirSync(join(f.media, 'web', '.partial')), [])
})

test('引用主节点附件的派单写明节点和取回方法，执行规则写明回传位置', async (t) => {
  const f = fixture(t)
  await f.a.ledger.dispatch('看图', `看 ${f.media}/web/2026-12-22/a.png`)
  assert.match(f.sent[0].text, /附件在节点 cloud 上[\s\S]*agent_mesh_shell_transfer/)
  assert.ok(f.sent[0].text.includes(join(f.media, 'outbox', '2026-12-22')))
  await f.a.ledger.dispatch('别的事', '不带附件')
  assert.doesNotMatch(f.sent[1].text, /附件在节点/)
})

test('复查行：只认整行、取最后一行、限定范围', () => {
  assert.deepEqual(parseRecheck('结论：在跑\n复查：30｜看构建', 0), { at: 1_800_000, text: '看构建' })
  assert.deepEqual(parseRecheck('复查：5｜旧\n复查: 10 分钟 | 新', 0), { at: 600_000, text: '新' })
  for (const bad of ['请复查：30｜看', '复查：0｜看', '复查：10081｜看', '复查：很快｜看', '复查：30', '复查：5｜旧\n复查：坏'])
    assert.equal(parseRecheck(bad, 0), undefined, bad)
})

test('隔时复查：第一次结果先回报，之后安静等待，到点在原会话续派，最终结果再回报', async (t) => {
  const f = fixture(t, { assistant: { maxRunning: 1 } })
  const w = await f.a.ledger.dispatch('盯构建', '看结果')
  f.done(w.id, '还在跑\n结论：没完\n复查：30｜看构建结果')
  assert.equal(f.a.ledger.work(w.id).state, 'rechecking')
  assert.equal(f.a.view().board.running[0].recheck.at, f.clock.now + 1_800_000)
  const [first] = f.a.ledger.work(w.id).events
  assert.equal(first.userResult, true)
  assert.match(first.text, /^没完\n\d\d-\d\d \d\d:\d\d 会自动复查：看构建结果$/)
  await f.a.tick()
  await f.a.idle()
  assert.equal(f.seen.length, 1)
  assert.equal(f.a.ledger.work(w.id).events.length, 0)
  // 等待复查不占名额。
  const other = await f.a.ledger.dispatch('别的事', '说明')
  assert.ok(other.id)
  f.clock.now += 1_800_000
  await f.a.ledger.check(false)
  assert.equal(f.sent.length, 2, '并发已满时留到下次')
  f.done(other.id, '结论：好了')
  await f.a.ledger.check(false)
  assert.equal(f.sent.length, 3)
  assert.equal(f.sent[2].conversation, 'c1')
  assert.match(f.sent[2].text, /看构建结果/)
  await f.a.ledger.check(false)
  assert.equal(f.sent.length, 3)
  assert.equal(f.a.ledger.work(w.id).recheckCount, 1)
  f.done(w.id, '结论：还在跑\n复查：10｜再看')
  assert.equal(f.a.ledger.work(w.id).events.length, 0, '连续复查没有新结论时不打扰')
  f.clock.now += 600_000
  await f.a.ledger.check(false)
  f.done(w.id, '结论：构建通过')
  assert.equal(f.a.ledger.work(w.id).state, 'done')
  assert.equal(f.a.ledger.work(w.id).events.at(-1).userResult, true)
})

test('复查：重启补一次、上限、停止、失败不解析、用户续派清零', async (t) => {
  const f = fixture(t)
  const w = await f.a.ledger.dispatch('盯', '说明')
  f.done(w.id, '复查：1｜看')
  f.clock.now += 86_400_000
  await f.a.ledger.check(true)
  assert.equal(f.sent.length, 2)
  const work = f.a.ledger.work(w.id)
  work.recheckCount = 20
  f.a.ledger.save(work)
  f.done(w.id, '结论：仍没好\n复查：1｜看')
  assert.equal(f.a.ledger.work(w.id).state, 'done')

  const tools = f.a.ledger.tools(true, () => {})
  const run = (name, args) => tools.get(name).run(JSON.stringify(args))
  assert.equal((await run('work_recheck', { id: w.id, after_minutes: 5, text: '再看' })).ok, true)
  await run('work_message', { id: w.id, text: '现在就看' })
  assert.deepEqual([f.a.ledger.work(w.id).state, f.a.ledger.work(w.id).recheck, f.a.ledger.work(w.id).recheckCount], ['running', undefined, 0])
  await assert.rejects(run('work_recheck', { id: w.id, after_minutes: 5, text: '再看' }), /还没结束/)
  f.done(w.id, '复查：1｜看', 'TASK_STATE_FAILED')
  assert.equal(f.a.ledger.work(w.id).state, 'failed')
  await run('work_recheck', { id: w.id, after_minutes: 5, text: '再看' })
  await f.a.ledger.stop(w.id)
  assert.equal(f.a.ledger.work(w.id).state, 'canceled')
  f.clock.now += 600_000
  const before = f.sent.length
  await f.a.ledger.check(false)
  assert.equal(f.sent.length, before)
})

test('复查续派：确认没派出按失败回报，结果不确定出恢复卡且不重发', async (t) => {
  let failure = new MeshError(-32004, '目标离线')
  let count = 0
  const f = fixture(t, {
    extra: {
      send: async () => {
        if (count++) throw failure
        return { delegationRef: 'delegation:d1', conversation: 'c1', target: { nodeId: 'a', agentId: 'b' }, disposition: 'pending' }
      },
    },
  })
  const w = await f.a.ledger.dispatch('盯', '说明')
  f.done(w.id, '复查：1｜看')
  f.clock.now += 60_000
  await f.a.ledger.check(false)
  assert.equal(f.a.ledger.work(w.id).state, 'failed')
  assert.match(f.a.ledger.work(w.id).conclusion, /复查没有派出：目标离线/)
  await f.a.ledger
    .tools(true, () => {})
    .get('work_recheck')
    .run(JSON.stringify({ id: w.id, after_minutes: 1, text: '看' }))
  failure = new Error('socket hang up')
  f.clock.now += 60_000
  await f.a.ledger.check(false)
  assert.equal(f.a.ledger.work(w.id).state, 'unknown')
  assert.deepEqual(
    f.a.ledger.actions().map((c) => c.kind),
    ['recovery'],
  )
  await f.a.ledger.check(false)
  assert.equal(count, 3)
})

test('巡查直办：只办用户交代且进行中的待办，不重复派，结果必须告诉用户', async (t) => {
  const f = fixture(t)
  const todo = (id, extra) =>
    f.store.put('assistant-todos', id, {
      id,
      title: id,
      status: 'open',
      createdIn: 'user',
      remindAt: new Date(f.clock.now).toISOString(),
      createdAt: '',
      updatedAt: '',
      urgency: 'normal',
      remindCount: 0,
      ...extra,
    })
  todo('t-user')
  todo('t-self', { createdIn: 'patrol' })
  todo('t-closed', { status: 'done' })
  const run = (todo_id) =>
    f.a.ledger
      .tools(false, () => {}, 'patrol')
      .get('work_create')
      .run(JSON.stringify({ todo_id, title: '办', brief: '说明' }))
  for (const id of ['t-self', 't-closed', 't-none']) assert.match((await run(id)).error, /work_propose/)
  const sent = await run('t-user')
  assert.ok(sent.id)
  assert.equal(f.store.get('assistant-todos', 't-user').workId, sent.id)
  assert.equal(f.store.get('assistant-todos', 't-user').status, 'open')
  assert.match((await run('t-user')).error, /已经有任务/)
  assert.equal(f.sent.length, 1)
  f.done(sent.id, '结论：办好了')
  const [event] = f.a.ledger.work(sent.id).events
  assert.equal(event.userResult, true)
  assert.equal(f.a.chat.quietAllowedFor({ origin: 'backflow', card: { items: [event] } }), false)
})

test('通话记录处理失败重试两次，成功后只留一条；三次都失败留说明', async (t) => {
  for (const fails of [2, 3]) {
    const timers = []
    const f = fixture(t, {
      assistant: { voice: { enabled: true, apiKeys: ['env:LIVE'] } },
      extra: { timers: { set: (fn, ms) => (timers.push({ fn, ms }), fn), clear() {} } },
    })
    const voice = new AssistantVoice(f.a, ports, { LIVE: 'synthetic-key-000' })
    t.after(() => voice.close())
    const { callId } = await voice.command('assistant.voice.open', {}, 'operator')
    const dir = join(f.stateDir, 'assistant', 'voice')
    f.replies.push(...Array.from({ length: fails }, () => new Error('上游故障')))
    await voice.command(
      'assistant.voice.record',
      {
        callId,
        startedAt: new Date(0).toISOString(),
        endedAt: new Date(5000).toISOString(),
        endReason: 'hangup',
        turns: [{ role: 'user', text: '记一下' }],
        tools: [],
        works: [],
      },
      'operator',
    )
    for (let i = 0; i < fails - (fails === 3 ? 1 : 0); i++) {
      await f.a.idle()
      assert.equal(f.a.history().turns.length, 0)
      assert.equal(ports.listUndeliveredCalls(dir).length, 1)
      timers.findLast((v) => v.ms === 30_000).fn()
    }
    await f.a.idle()
    const turns = f.conv().turns
    assert.equal(turns.length, 1)
    assert.equal(turns[0].card.title, '通话记录')
    assert.equal(turns[0].failed, fails === 3 ? true : undefined)
    if (fails === 3) assert.match(turns[0].reply, /没有处理成功/)
    assert.deepEqual(ports.listUndeliveredCalls(dir), [])
  }
})

test('通话记录已经做过操作时失败不重试', async (t) => {
  const f = fixture(t, { assistant: { voice: { enabled: true, apiKeys: ['env:LIVE'] } } })
  const voice = new AssistantVoice(f.a, ports, { LIVE: 'synthetic-key-000' })
  t.after(() => voice.close())
  const { callId } = await voice.command('assistant.voice.open', {}, 'operator')
  f.replies.push(call('note_add', { title: '便签' }), new Error('上游故障'))
  await voice.command(
    'assistant.voice.record',
    {
      callId,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(5000).toISOString(),
      endReason: 'hangup',
      turns: [{ role: 'user', text: '记一下' }],
      tools: [],
      works: [],
    },
    'operator',
  )
  await f.a.idle()
  assert.match(f.conv().turns[0].reply, /已经做过的操作照旧有效/)
  assert.deepEqual(ports.listUndeliveredCalls(join(f.stateDir, 'assistant', 'voice')), [])
})
