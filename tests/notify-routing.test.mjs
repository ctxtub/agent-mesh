// provenance: synthetic — 假发送函数与假宿主命令；每类通知发到哪里、长什么样，以及显示名从哪里来。
import assert from 'node:assert/strict'
import test from 'node:test'
import caller from '@agent-mesh/adapter-caller'
import t3 from '@agent-mesh/adapter-t3'
import feishu from '@agent-mesh/channel-feishu'
import { Store } from '@agent-mesh/store'
import { AutomationService } from '../packages/assistant/automation/lib/scheduler.js'
import { NotifyService } from '../packages/collab/notify/lib/service.js'
import { NodeInfo } from '../packages/core/host/lib/node.js'
import { assistantHost, DIRECT_CHANNELS } from './helpers/assistant-host.mjs'
import { until } from './helpers.mjs'

const CHATS = { direct: { kind: 'feishu', ref: 'oc_owner' }, group: { kind: 'feishu', ref: 'oc_group' } }

/** 群和个人对话都配置好的主节点，没有助理。results 给出各处的发送结果，log 按先后记下发到哪里。 */
function setup(t, { results = {}, without = [] } = {}) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const log = []
  const send = (id) => async (message) => {
    log.push([id, message])
    return results[id] ? { status: results[id], error: `${id} 原因` } : { status: 'sent' }
  }
  const config = { enabled: true, tickMs: 15000, notices: { retentionDays: 30 }, runs: { retentionDays: 90 }, notify: {} }
  const now = () => Date.parse('2026-12-25T04:00:00Z')
  const notify = new NotifyService({
    store,
    config,
    senders: new Map(without.includes('feishu') ? [] : [['feishu', send('feishu')]]),
    chats: new Map([['feishu', CHATS.group]]),
    ...(without.includes('direct') ? {} : { direct: { send: send('direct'), chat: CHATS.direct } }),
    primary: null,
    peer: {},
    audit: () => {},
    now,
  })
  return { store, config, now, log, notify, places: () => log.map(([id]) => id), notices: () => store.all('automation-notices') }
}

let seq = 0
const post = (f, args) => f.notify.post({ source: '脚本', title: '标题', text: '正文', deliveryId: `d${++seq}`, ...args })
const send = (f, args) => f.notify.send({ node: 'cloud', agent: 'dsh' }, { title: '标题', text: '正文', dedupeKey: `d${++seq}`, ...args })
const speak = (f, args) => f.notify.speak({ node: 'cloud' }, { text: '你好', urgency: 'normal', dedupeKey: `d${++seq}`, ...args })

test('notice post、Agent 通知和系统提醒都只发群，紧急的一律进收件箱', async (t) => {
  for (const [args, places, channels] of [
    [{}, [], { inbox: 'delivered' }],
    [{ urgency: 'urgent' }, [], { inbox: 'delivered' }],
    [{ channels: 'all' }, ['feishu'], { inbox: 'delivered', feishu: 'sent' }],
    [{ channels: 'all', urgency: 'urgent' }, ['feishu'], { inbox: 'delivered', feishu: 'sent' }],
    [{ channels: ['feishu'] }, ['feishu'], { inbox: 'not_requested', feishu: 'sent' }],
    [{ channels: ['feishu'], urgency: 'urgent' }, ['feishu'], { inbox: 'delivered', feishu: 'sent' }],
  ]) {
    const f = setup(t)
    assert.deepEqual([(await post(f, args)).channels, f.places()], [channels, places], JSON.stringify(args))
  }
  const f = setup(t)
  // 个人对话不能点名。
  await assert.rejects(post(f, { channels: ['direct'] }), /Notice channel is not configured on this node: direct/)
  for (const urgency of ['normal', 'urgent']) assert.deepEqual((await send(f, { urgency })).channels, { feishu: 'sent', inbox: 'delivered' })
  f.notify.tell({ source: 'mcp', title: '登录已失效', text: '请重新登录', urgency: 'urgent' })
  await until(() => f.notices().some((n) => n.title === '登录已失效' && n.channels.feishu === 'sent'))
  assert.deepEqual(f.places(), ['feishu', 'feishu', 'feishu'])

  const only = setup(t, { without: ['feishu'] })
  assert.deepEqual((await post(only, { channels: 'all' })).channels, { inbox: 'delivered' })
  assert.deepEqual(only.places(), [], '没有群也不会改发个人对话')
})

test('助理说的话发个人对话，只有正文；明确失败退群一次，急事不退，不确定的不补发', async (t) => {
  const f = setup(t)
  assert.deepEqual(await speak(f), { direct: 'sent' })
  assert.deepEqual(f.log, [['direct', { text: '你好', format: 'markdown' }]])
  assert.equal(f.notices()[0].channels.inbox, undefined, '自己说的话不进收件箱')

  const failed = setup(t, { results: { direct: 'failed' } })
  assert.deepEqual(await speak(failed), { direct: 'failed', feishu: 'sent' })
  assert.equal(failed.notices()[0].pushError, 'direct 原因')
  assert.deepEqual(await speak(failed, { backup: false }), { direct: 'failed' })
  assert.deepEqual(failed.places(), ['direct', 'feishu', 'direct'])

  const unknown = setup(t, { results: { direct: 'unknown' } })
  assert.deepEqual(await speak(unknown), { direct: 'unknown' })
  assert.deepEqual(unknown.places(), ['direct'])

  // 退到群里时不能提醒所有人。
  const mention = setup(t, { results: { direct: 'failed' } })
  await speak(mention, { text: '<at user_id="all">全体</at>看一下@所有人' })
  assert.deepEqual(mention.log.at(-1), ['feishu', { text: '全体看一下', format: 'markdown' }])

  // 没有配置个人对话的节点发群；先推的渠道送达后不再外投。
  const group = setup(t, { without: ['direct'] })
  assert.deepEqual(await speak(group), { feishu: 'sent' })
  assert.deepEqual(await speak(group, { direct: { channel: 'wechat', state: 'delivered' } }), { wechat: 'delivered' })
  assert.deepEqual(group.places(), ['feishu'])
  assert.equal(group.notify.direct, undefined)
})

test('往聊天会话里发的每条消息，开始和结束各告知一次，带上是哪个会话', async (t) => {
  const f = setup(t, { results: { direct: 'failed' } })
  const events = []
  const stop = f.notify.watch((event) => events.push(event))
  await send(f)
  await speak(f)
  assert.deepEqual(events, [
    { to: CHATS.group, state: 'sending', inHistory: false },
    { to: CHATS.group, state: 'sent', inHistory: false },
    { to: CHATS.direct, state: 'sending', inHistory: true },
    { to: CHATS.direct, state: 'failed', inHistory: true },
    { to: CHATS.group, state: 'sending', inHistory: true },
    { to: CHATS.group, state: 'sent', inHistory: true },
  ])
  stop()
  await send(f)
  assert.equal(events.length, 6)
})

const task = (id, deliverTo, command = 'ok', run = {}) => ({
  id,
  title: id,
  rrule: 'DTSTART;TZID=Asia/Shanghai:20261110T080000\nRRULE:FREQ=DAILY;BYHOUR=8;BYMINUTE=0',
  enabled: true,
  kind: 'program',
  run: { node: 'cloud', command, ...run },
  deliver: { channels: deliverTo },
})

test('定时任务：正常结果原样发，失败和状态提交失败带标题和来源，都不发个人对话', async (t) => {
  const run = async (spec) => {
    const f = setup(t)
    const service = new AutomationService({
      store: f.store,
      config: f.config,
      notify: f.notify,
      exec: async ({ command }) => {
        if (command === 'ok') return { exitCode: 0, stdout: '**结果**' }
        if (command === 'urgent') return { exitCode: 0, stdout: `结果\n${JSON.stringify({ text: '急事', urgency: 'urgent' })}` }
        return { exitCode: 1, stdout: '', stderr: 'boom' }
      },
      delegateSend: async () => ({ delegationRef: 'd' }),
      delegateStatus: () => ({ disposition: 'pending' }),
      diagnose: (e) => assert.fail(e),
      now: f.now,
      timers: { set: () => 0, clear: () => {} },
    })
    await service.jobs.set([spec], { by: 'op' })
    if (spec.run.commit) service.run({ id: spec.id, slot: '2026-12-25T00:00:00Z', confirmUnsent: true })
    else service.run({ id: spec.id })
    await service.idle()
    return { sent: f.log.map(([id, message]) => [id, message.title ?? message.text]), inbox: f.notices().map((n) => n.channels.inbox), log: f.log }
  }
  const fail = 'a 运行失败'
  for (const [name, spec, sent, inbox] of [
    ['正常', task('a', ['feishu', 'inbox']), [['feishu', '**结果**']], ['delivered']],
    ['正常但只发群', task('a', ['feishu']), [['feishu', '**结果**']], [undefined]],
    ['紧急的结果也进收件箱', task('a', ['feishu'], 'urgent'), [['feishu', '急事']], ['delivered']],
    ['只进收件箱', task('a', ['inbox']), [], ['delivered']],
    ['失败', task('a', ['feishu', 'inbox'], 'fail'), [['feishu', fail]], ['delivered']],
    ['只发群的任务失败', task('a', ['feishu'], 'fail'), [['feishu', fail]], ['delivered']],
    ['只进收件箱的任务失败', task('a', ['inbox'], 'fail'), [], ['delivered']],
    ['不通知的任务失败', task('a', [], 'fail'), [], ['not_requested']],
  ]) {
    const result = await run(spec)
    assert.deepEqual([result.sent, result.inbox], [sent, inbox], name)
  }
  const commit = await run(task('a', ['feishu', 'inbox'], 'ok', { commit: { node: 'cloud', command: 'fail' } }))
  assert.deepEqual(commit.log[1], ['feishu', { title: 'a 状态提交失败', text: 'boom', format: 'plain', from: '定时任务' }])
  await assert.rejects(run(task('a', ['direct', 'inbox'])), /channels\[0\]/)
})

test('群消息：标题和来源各占一处，正文不重复标题，原样文字不解析', async (t) => {
  const f = setup(t)
  await post(f, { channels: 'all', title: '日报', text: '## **日报**\n\n今天一切正常', format: 'markdown' })
  await post(f, { channels: 'all', title: '日志', text: '$ ls\n**a**' })
  assert.deepEqual(
    f.log.map(([, message]) => message),
    [
      { title: '日报', text: '今天一切正常', format: 'markdown', from: '脚本' },
      { title: '日志', text: '$ ls\n**a**', format: 'plain', from: '脚本' },
    ],
  )
})

const FEISHU_CONFIG = {
  automation: {
    feishu: { appId: 'cli_notice', appSecret: 'env:NOTICE', chatId: 'oc_group' },
    assistant: { channels: { feishu: { enabled: true, appId: 'cli_chat', appSecret: 'env:CHAT', ownerOpenIds: ['ou_x'], ownerChatId: 'oc_owner' } } },
  },
}
const FEISHU_ENV = { NOTICE: 'notice-secret-fixture', CHAT: 'chat-secret-fixture' }

/** 拦下飞书接口，记录请求。answer 是发消息接口的应答。 */
function feishuApi(t) {
  const api = { requests: [], answer: { code: 0, data: {} } }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    api.requests.push([new URL(url).pathname, JSON.parse(init.body)])
    return Response.json(url.includes('/auth/') ? { code: 0, tenant_access_token: 't-fixture', expire: 7200 } : api.answer)
  })
  return api
}

test('飞书消息：标题加粗单独一段，来源在最后一段；没有标题和来源的保持原来的样子', async (t) => {
  const api = feishuApi(t)
  const send = feishu.extensions.noticeChannel.open(FEISHU_CONFIG, FEISHU_ENV)
  const bodies = () =>
    api.requests.splice(0).flatMap(([path, body]) => {
      if (path.includes('/auth/')) return []
      const content = JSON.parse(body.content)
      return [[body.msg_type, content.zh_cn?.content ?? content]]
    })
  const title = [{ tag: 'text', text: '磁盘空间不足', style: ['bold'] }]
  const from = [{ tag: 'text', text: '- 来自 Mac mini 上的 DSH' }]
  await send({ title: '磁盘空间不足', text: '只剩 **3** GiB', format: 'markdown', from: 'Mac mini 上的 DSH' })
  assert.deepEqual(bodies(), [['post', [title, [{ tag: 'md', text: '只剩 **3** GiB' }], from]]])
  await send({ title: '磁盘空间不足', text: 'a **b**\n\nc', format: 'plain', from: 'Mac mini 上的 DSH' })
  assert.deepEqual(bodies(), [['post', [title, ...['a **b**', '', 'c'].map((text) => [{ tag: 'text', text }]), from]]])
  await send({ title: '磁盘空间不足', text: '', format: 'plain', from: 'Mac mini 上的 DSH' })
  assert.deepEqual(bodies(), [['post', [title, from]]])
  await send({ title: '日报 失败', text: '超时', format: 'plain', from: '定时任务' })
  assert.equal(bodies()[0][1].at(-1)[0].text, '- 来自定时任务')

  // 长正文分段时，标题只在第一段，来源只在最后一段。
  await send({ title: '磁盘空间不足', text: '长'.repeat(9000), format: 'markdown', from: 'Mac mini 上的 DSH' })
  assert.deepEqual(
    bodies().map(([, content]) => [content.length, content[0][0].style?.[0], content.at(-1)[0].text === from[0].text]),
    [
      [2, 'bold', false],
      [1, undefined, false],
      [2, undefined, true],
    ],
  )
  await send({ text: '你好', format: 'plain' })
  await send({ text: '**你好**', format: 'markdown' })
  assert.deepEqual(bodies(), [
    ['text', { text: '你好' }],
    ['post', [[{ tag: 'md', text: '**你好**' }]]],
  ])
})

test('飞书个人对话：用助理渠道自己的凭据发到 ownerChatId，失败原因不带会话编号', async (t) => {
  const { openDirect, open, chats } = feishu.extensions.noticeChannel
  const config = FEISHU_CONFIG
  const env = FEISHU_ENV
  const api = feishuApi(t)
  const { requests } = api
  assert.deepEqual(await openDirect(config, env)({ text: '你好', format: 'plain' }), { status: 'sent' })
  assert.deepEqual(requests[0][1], { app_id: 'cli_chat', app_secret: 'chat-secret-fixture' })
  assert.equal(requests[1][1].receive_id, 'oc_owner')
  api.answer = { code: 230002, msg: 'Bot is not in chat oc_owner' }
  assert.deepEqual(await openDirect(config, env)({ text: '你好', format: 'plain' }), { status: 'failed', error: 'Bot is not in chat [会话]' })
  assert.deepEqual(chats(config), { group: 'oc_group', direct: 'oc_owner' })

  // 没填 ownerChatId 就没有个人对话；填成通知群时报错，不会把私事发进群。
  const channel = config.automation.assistant.channels.feishu
  const change = (ownerChatId) => ({ automation: { ...config.automation, assistant: { channels: { feishu: { ...channel, ownerChatId } } } } })
  assert.equal(openDirect(change(undefined), env), undefined)
  assert.equal(chats(change(undefined)).direct, undefined)
  assert.throws(() => openDirect(change('oc_group'), env), /ownerChatId must be the private chat/)
  assert.equal(open({ automation: {} }, env), undefined)
  assert.equal(openDirect({ automation: {} }, env), undefined)
})

test('显示名：节点取 displayName，没写用别名；宿主取适配包登记的名字；通知和控制台收件箱用同一份', async (t) => {
  const node = new NodeInfo({
    nodeId: 'cloud-primary',
    alias: 'cloud',
    displayName: '云服务器',
    peers: { 'mac-primary': { alias: 'mac', displayName: 'Mac mini' }, 'laptop-primary': { alias: 'laptop' } },
  })
  assert.deepEqual(
    [undefined, 'cloud-primary', 'mac', 'mac-primary', 'laptop-primary', '没见过'].map((name) => node.label(name)),
    ['云服务器', '云服务器', 'Mac mini', 'Mac mini', 'laptop', '没见过'],
  )

  const group = []
  const f = await assistantHost(t, {
    alias: 'cloud',
    channels: DIRECT_CHANNELS,
    automation: { notify: {} },
    config: { displayName: '云服务器', peers: { 'mac-primary': { alias: 'mac', displayName: 'Mac mini', inboundSecretEnv: 'TEST_TOKEN' } } },
    noticeSend: async (message) => (group.push(message), { status: 'sent' }),
    directSend: async () => ({ status: 'sent' }),
    extra: [t3, caller],
  })
  const notify = f.ctx.get('meshNotify')
  await f.facade.assistant.tick()
  await notify.send({ node: 'mac', agent: 'dsh' }, { title: '构建完成', text: '正文' })
  assert.equal(group[0].from, 'Mac mini 上的 DSH')
  const { items } = await f.call('assistant.view', { panel: 'inbox' })
  assert.equal(items[0].source, 'Mac mini 上的 DSH')
  assert.equal(f.store.all('automation-notices')[0].source, 'agent:mac/dsh', '收件箱里存的来源不变')
  assert.deepEqual(
    ['agent:cloud/claude', 'agent:cloud/mesh', 'agent:mac/claude-code', 'agent:laptop/自定义', 'Agent Mesh', 'AI 日报'].map((source) =>
      notify.sourceName(source),
    ),
    ['云服务器上的 Claude Code', '云服务器上的 Agent Mesh', 'Mac mini 上的 Claude Code', 'laptop 上的自定义', 'Agent Mesh', 'AI 日报'],
  )
})
