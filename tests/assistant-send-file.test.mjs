// provenance: synthetic — 假渠道、脚本大脑和受控时钟；助理发文件、记录已发文件，以及夜里照推用户派的活。
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { assistantHost, CHANNELS, DIRECT_CHANNELS, FS, WX } from './helpers/assistant-host.mjs'
import { createScriptedBrain } from './helpers/scripted-brain.mjs'

const TOOL = 'feishu_send_file'
const GROUP = { kind: 'feishu', ref: 'group-chat' }
const DIRECT = { kind: 'feishu', ref: FS.ref }
const call = (args) => ({ content: '', toolCalls: [{ id: 'one', type: 'function', function: { name: TOOL, arguments: JSON.stringify(args) } }] })
const say = (content) => ({ content, toolCalls: [] })

/** 配置了个人对话和群的主节点；file 在文件发出前调用，抛错即发送失败。 */
async function setup(t, { hm = '10:00', file = () => {}, ...options } = {}) {
  const clock = { now: Date.parse(`2026-12-25T${hm}:00+08:00`) }
  const seen = []
  const replies = []
  const pushed = []
  const f = await assistantHost(t, {
    alias: 'cloud',
    clock: { now: () => clock.now },
    automation: { notify: {} },
    channels: DIRECT_CHANNELS,
    noticeSend: async () => ({ status: 'sent' }),
    directSend: async ({ text }) => {
      pushed.push(text)
      return { status: 'sent' }
    },
    brain: createScriptedBrain(async (messages, tools) => {
      seen.push({ messages: structuredClone(messages), tools })
      return replies.shift() ?? say('好的')
    }),
    hook: (action, _kind, ...args) => (action === 'file' ? file(...args) : undefined),
    ...options,
  })
  t.mock.method(f.ctx.meshDelegations, 'send', async () => ({ delegationRef: 'delegation:one', conversation: 'one', disposition: 'pending' }))
  const { assistant: a } = f.facade
  const tick = async () => {
    await a.tick()
    await a.idle()
  }
  return {
    ...f,
    a,
    clock,
    seen,
    replies,
    pushed,
    tick,
    files: () => f.events.filter(([name]) => name === 'file').map(([, to, path]) => [to, path]),
    tool: () => seen.at(-1).tools.find((v) => v.function.name === TOOL)?.function,
    /** 上一轮里发文件工具的返回。 */
    result: () => JSON.parse(seen.at(-1).messages.findLast((m) => m.role === 'tool').content),
    items: () => JSON.parse(seen.at(-1).messages[1].content.split('</turnState>\n\n')[1]).items,
    async turn(text, channel) {
      a.turn(channel ? { text, channel } : { text })
      await a.idle()
    },
    done(work, text = '做好了') {
      a.ledger.observe(a.ledger.work(work.id), {
        disposition: 'completed',
        task: { id: 'task', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text }] }] },
      })
      return tick()
    },
  }
}

test('每种轮次都能发文件，发到个人对话还是群由模型选；本轮就在个人对话里的，回在用户那条消息上', async (t) => {
  const f = await setup(t)
  const send = (path, to) => f.replies.push(call({ path, to }))
  const origins = []
  const check = (path, to) => {
    origins.push(f.a.history().turns.at(-1).origin)
    assert.deepEqual(f.files().at(-1), [to, path])
    assert.deepEqual(f.result(), { ok: true })
    assert.deepEqual(f.tool().parameters.properties.to.enum, ['个人对话', '群'])
  }
  send('/tmp/飞书.pdf', '个人对话')
  await f.turn('发我', FS)
  check('/tmp/飞书.pdf', FS)
  send('/tmp/飞书群.pdf', '群')
  await f.turn('发群里', FS)
  check('/tmp/飞书群.pdf', GROUP)
  send('/tmp/网页.pdf', '个人对话')
  await f.turn('发我飞书')
  check('/tmp/网页.pdf', DIRECT)
  send('/tmp/微信.pdf', '个人对话')
  await f.turn('发我飞书', WX)
  check('/tmp/微信.pdf', DIRECT)

  send('/tmp/定时.pdf', '群')
  f.a.schedule({ jobId: 'j', title: '周报', text: '生成周报发群里', runId: 'r' })
  await f.a.idle()
  check('/tmp/定时.pdf', GROUP)
  send('/tmp/进展.pdf', '个人对话')
  await f.done(await f.a.ledger.dispatch('做文档', '做文档发我'))
  check('/tmp/进展.pdf', DIRECT)
  f.store.put('assistant-todos', 't', {
    id: 't',
    title: '待办',
    status: 'open',
    remindAt: new Date(f.clock.now).toISOString(),
    urgency: 'normal',
    remindCount: 0,
  })
  send('/tmp/巡查.pdf', '个人对话')
  await f.tick()
  check('/tmp/巡查.pdf', DIRECT)
  assert.deepEqual(origins, ['user', 'user', 'user', 'user', 'schedule', 'backflow', 'patrol'])

  const settings = await f.settings()
  assert.deepEqual(settings.tools.find(({ name }) => name === TOOL).origins, ['user', 'backflow', 'patrol', 'schedule'])
})

test('没有配置个人对话时，只在飞书对话里提供原来的发文件工具', async (t) => {
  const f = await setup(t, { channels: CHANNELS, directSend: undefined })
  await f.turn('你好', FS)
  assert.deepEqual(Object.keys(f.tool().parameters.properties), ['path'])
  await f.turn('你好')
  assert.equal(f.tool(), undefined)
})

test('没发成的把原因告诉模型，请求发出后没有结果的另外说明不要重发，都不算发过', async (t) => {
  let error
  const f = await setup(t, {
    file: () => {
      throw error
    },
  })
  for (const [thrown, expected] of [
    [Object.assign(new Error('飞书没收'), { notSent: true }), '飞书没收'],
    [Object.assign(new Error('请求超时'), { notSent: false }), '请求超时。不确定有没有发到，不要重发'],
  ]) {
    error = thrown
    f.replies.push(call({ path: '/tmp/a.pdf', to: '个人对话' }))
    const work = await f.a.ledger.dispatch(expected, '做文档发我')
    await f.done(work)
    assert.deepEqual(f.result(), { error: expected })
    assert.equal(f.a.ledger.work(work.id).sentFiles, undefined)
  }
  f.replies.push(call({ path: 'a.pdf', to: '个人对话' }))
  await f.turn('发我', FS)
  assert.deepEqual(f.result(), { error: '请使用绝对路径' })
  f.replies.push(call({ path: '/tmp/a.pdf', to: '别处' }))
  await f.turn('发我', FS)
  assert.deepEqual(f.result(), { error: '只能发到个人对话或群' })
  assert.deepEqual(f.files(), [])
})

test('任务的文件发出后记在任务上，再汇报时模型看得到', async (t) => {
  const f = await setup(t)
  const work = await f.a.ledger.dispatch('做文档', '做文档发我')
  f.replies.push(call({ path: '/tmp/a.pdf', to: '个人对话' }))
  await f.done(work)
  assert.equal('sentFiles' in f.items()[0], false)
  const saved = f.a.ledger.work(work.id)
  assert.deepEqual(saved.sentFiles, ['/tmp/a.pdf'])
  assert.equal(saved.timeline.at(-1).text, '已把 a.pdf 发给用户')
  f.a.ledger.save(saved, '补一句', true)
  await f.tick()
  assert.deepEqual(f.items()[0].sentFiles, ['/tmp/a.pdf'])
  // 用户让改了再发的，改完照发。
  await f.a.ledger.dispatch(work.title, '改一下再发我', f.a.ledger.work(work.id))
  assert.equal(f.a.ledger.work(work.id).sentFiles, undefined)
})

test('从网页发到个人对话的文件算插话，之后在个人对话里说“好的”不会提交刚提过的卡', async (t) => {
  for (const [from, refused] of [
    [undefined, true],
    [FS, false],
  ]) {
    const f = await setup(t)
    const id = `card${'0'.repeat(20)}`
    const options = [
      { id: 'yes', label: '同意' },
      { id: 'no', label: '不办' },
    ]
    const questions = [{ kind: 'single', id: 'q', prompt: '要不要做？', options }]
    f.store.put('assistant-actions', id, {
      id,
      kind: 'proposal',
      title: '清理旧备份',
      brief: '清理',
      channel: DIRECT,
      created: '2026-12-25T01:00:00.000Z',
      questions,
    })
    f.replies.push(call({ path: '/tmp/a.pdf', to: '个人对话' }), say('发了，「清理旧备份」要不要做？'))
    if (!from) {
      f.replies.unshift(say('「清理旧备份」要不要做？'))
      await f.turn('有什么要我定的', FS)
    }
    await f.turn('发我飞书', from)
    f.clock.now += 5000
    f.replies.push({
      content: '',
      toolCalls: [
        {
          id: 'd',
          type: 'function',
          function: { name: 'decision_answer', arguments: JSON.stringify({ code: id.slice(0, 10), choices: ['同意'], quote: '好的' }) },
        },
      ],
    })
    await f.turn('好的', FS)
    assert.equal(/可能在回答别的事，本次未提交/.test(JSON.stringify(f.result())), refused, JSON.stringify(f.result()))
  }
})

test('用户派的活夜里照推结果，不是用户派的和定时事项夜里不推', async (t) => {
  const f = await setup(t, { hm: '23:30' })
  const last = () => f.a.history().turns.at(-1)
  await f.done(await f.a.ledger.dispatch('做文档', '做文档发我'))
  assert.equal(last().origin, 'backflow')
  assert.equal(last().notPushed, undefined)
  assert.deepEqual(f.pushed, ['好的'])

  const other = await f.a.ledger.dispatch('巡查派的', '巡查派的', undefined, false, undefined, 'patrol')
  assert.equal(f.a.ledger.work(other.id).origin, 'patrol')
  await f.done(other)
  assert.equal(last().notPushed, 'quiet-hours')
  f.a.schedule({ jobId: 'j', title: '周报', text: '生成周报', runId: 'r' })
  await f.a.idle()
  assert.equal(last().notPushed, 'quiet-hours')
  assert.equal(f.pushed.length, 1)
})

test('发出的文件记进这一轮，网页上看得到；从发出这天算保留期，重发过期的照实说', async (t) => {
  const f = await setup(t)
  const media = join(f.a.p.stateDir, 'assistant', 'media')
  const old = join(media, 'web', '2026-11-26')
  mkdirSync(old, { recursive: true })
  const photo = join(old, '0123abcd-合影.png')
  const paper = join(f.a.p.stateDir, '报告 终稿.pdf')
  writeFileSync(photo, 'png')
  writeFileSync(paper, '%PDF-1', { mode: 0o644 })
  f.replies.push(call({ path: photo, to: '个人对话' }), call({ path: paper, to: '个人对话' }), say('发你了'))
  await f.turn('把合影和报告发我')
  const { sent } = f.a.history().turns.at(-1)
  assert.deepEqual(
    sent.map(({ kind, name, size }) => [kind, name, size]),
    [
      ['image', '合影.png', 3],
      ['file', '报告 终稿.pdf', 6],
    ],
  )
  assert.ok(sent.every(({ path }) => path.startsWith(join(media, 'sent', '2026-12-25') + '/')))
  assert.equal(statSync(sent[0].path).ino, statSync(photo).ino)
  assert.equal(statSync(sent[1].path).mode & 0o777, 0o600)
  assert.equal(statSync(paper).mode & 0o777, 0o644)
  rmSync(old, { recursive: true })
  const shown = f.a.view().conversation.turns.at(-1).sent
  assert.deepEqual(
    shown.map(({ name, expired }) => [name, expired]),
    [
      ['合影.png', undefined],
      ['报告 终稿.pdf', undefined],
    ],
  )
  assert.doesNotMatch(JSON.stringify(shown), /media/)

  f.replies.push(call({ path: photo, to: '个人对话' }))
  await f.turn('再发一次合影')
  assert.deepEqual(f.result(), { error: '文件已过期，会话附件只保留 30 天' })
  assert.equal(f.a.history().turns.at(-1).sent, undefined)
  assert.equal(f.files().length, 2)

  // 发到了但留不下来，不当成没发到。
  f.replies.push(call({ path: '/tmp/没有这个文件.pdf', to: '群' }))
  await f.turn('发群里')
  assert.deepEqual(f.result(), { ok: true })
})
