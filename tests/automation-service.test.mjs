// provenance: synthetic — 定时任务在节点服务上的装配：命令表、operator 门禁、未开启时 -32004、
// 观察段 automation 按调用方作用域去掉正文、从节点开启自动化报配置错误。任务定义与输出均为合成数据。

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '@agent-mesh/store'
import { parse } from '../apps/cli/lib/args.js'
import { MeshNode } from '../apps/cli/lib/daemon.js'
import { NotifyService } from '../packages/collab/notify/lib/service.js'
import { fixturePlugins, node, operator, TOKEN, tmpRoot, until } from './helpers.mjs'

const host = { id: 'host-scope-fixture', agentId: 'one', deliveryMode: 'manual-inbox' }
const RRULE = 'DTSTART;TZID=Asia/Shanghai:20261110T080000\nRRULE:FREQ=DAILY;BYHOUR=8,22;BYMINUTE=0'

test('未开启自动化：job.* 与 notice.* 报 -32004，观察段返回 {enabled:false}', async (t) => {
  const n = await node(t)
  for (const method of ['job.list', 'job.show', 'job.history', 'job.runs', 'notice.list', 'notice.read', 'notice.post'])
    await assert.rejects(
      n.host.command(operator, method, { id: 'x' }),
      (e) => e.code === -32004 && e.message === 'Automation is not enabled on this node',
      method,
    )
  assert.equal(n.ctx.get('meshAutomation'), undefined)
  const { meshes } = await n.host.observation.query(operator, { mesh: 'local', section: 'automation' })
  assert.deepEqual(meshes[0].result, { enabled: false })
})

test('开启自动化：写命令要求 operator，宿主身份读不到输出摘要与通知正文', async (t) => {
  const n = await node(t, { config: { automation: { enabled: true, tickMs: 300000 } } })
  assert.ok(n.ctx.meshAutomation)
  const jobs = [{ id: 'usage', title: '用量', rrule: RRULE, kind: 'program', run: { node: 'test', command: 'echo hi' }, deliver: { channels: [] } }]
  await assert.rejects(n.host.command(host, 'job.set', { jobs }), (e) => e.code === -32004 && /Operator command required/.test(e.message))
  const written = await n.host.command(operator, 'job.set', { jobs, note: '首次' })
  assert.equal(written.version, 1)
  const listed = await n.host.command(host, 'job.list', {})
  assert.equal(listed.jobs[0].id, 'usage')
  assert.equal(listed.jobs[0].nextRunAt, null)
  // 本测试节点没有 shell 通道：运行以失败告终，失败说明写进 Mesh 通知（channels 为空不外投）。
  const { runId } = await n.host.command(operator, 'job.run', { id: 'usage' })
  await n.ctx.meshAutomation.idle()
  const opRuns = await n.host.command(operator, 'job.runs', { id: 'usage' })
  assert.equal(opRuns.items[0].runId, runId)
  assert.equal(opRuns.items[0].status, 'failed')
  assert.ok(opRuns.items[0].outputExcerpt)
  const hostRuns = await n.host.command(host, 'job.runs', {})
  assert.equal(Object.hasOwn(hostRuns.items[0], 'outputExcerpt'), false)
  const notices = await n.host.command(host, 'notice.list', {})
  assert.equal(notices.items.length, 1)
  const id = notices.items[0].id
  assert.equal((await n.host.command(host, 'notice.read', { id })).text, undefined)
  assert.match((await n.host.command(operator, 'notice.read', { id })).text, /运行失败/)
  await assert.rejects(n.host.command(host, 'notice.ack', { id }), (e) => e.code === -32004)
  assert.equal((await n.host.command(operator, 'notice.ack', { id })).status, 'acked')
  // 观察段：operator 带 outputExcerpt；宿主身份即使传 hostView:false 也不带。
  const op = (await n.host.observation.query(operator, { mesh: 'local', section: 'automation' })).meshes[0].result
  assert.equal(op.enabled, true)
  assert.equal(typeof op.runs[0].outputExcerpt, 'string')
  const hv = (await n.host.observation.query(host, { mesh: 'local', section: 'automation', hostView: false })).meshes[0].result
  assert.equal(Object.hasOwn(hv.runs[0], 'outputExcerpt'), false)
  assert.deepEqual(Object.keys(hv), ['enabled', 'version', 'now', 'jobs', 'runs'])
})

test('从节点开启自动化：配置校验报错', async () => {
  const dir = tmpRoot()
  const input = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'edge',
    alias: 'edge',
    stateDir: join(dir, 'state'),
    listen: { host: '127.0.0.1', port: 0 },
    agents: { one: { plugin: 'fake', cwd: dir, connector: 'one' } },
    peers: { hub: { alias: 'hub', baseUrl: 'https://hub.example.invalid', secretEnv: 'TEST_TOKEN' } },
    topology: { primary: 'hub' },
    automation: { enabled: true },
  }
  await assert.rejects(
    async () => new MeshNode(input, { instanceRoot: join(dir, 'instance'), drivers: new Map(), env: { TEST_TOKEN: TOKEN }, plugins: fixturePlugins }).start(),
    /automation\.enabled is only allowed on the primary/,
  )
})

test('CLI 解析：job/notice 的新选项被接受', () => {
  const { flags, positionals } = parse(['job', 'run', 'usage', '--slot', '2026-12-18T00:00:00Z', '--confirm-unsent', '--no-deliver'])
  assert.deepEqual(positionals, ['job', 'run', 'usage'])
  assert.deepEqual(flags, { slot: '2026-12-18T00:00:00Z', 'confirm-unsent': true, 'no-deliver': true })
  assert.deepEqual(parse(['notice', 'list', '--status', 'unread', '--since', '2026-12-01T00:00:00Z', '--before', 'c']).flags, {
    status: 'unread',
    since: '2026-12-01T00:00:00Z',
    before: 'c',
  })
  assert.deepEqual(
    parse([
      'notice',
      'post',
      '--source',
      'cron',
      '--title',
      't',
      '--text-file',
      '/tmp/a.txt',
      '--urgency',
      'urgent',
      '--markdown',
      '--delivery-id',
      'd1',
      '--channel',
      'all',
      '--admin-file',
      '/tmp/op.json',
    ]).flags,
    {
      source: 'cron',
      title: 't',
      'text-file': '/tmp/a.txt',
      urgency: 'urgent',
      markdown: true,
      'delivery-id': 'd1',
      channel: 'all',
      'admin-file': '/tmp/op.json',
    },
  )
})

test('notice.post：仅 operator 可写，入库 channels.inbox=delivered，幂等、冲突与缺省 deliveryId', async (t) => {
  const n = await node(t, { config: { automation: { enabled: true, tickMs: 300000 } } })
  const payload = { source: 'gmail', title: '新邮件提醒', text: '收到一封重要邮件', deliveryId: 'gmail:2026-12-19:1' }
  await assert.rejects(n.host.command(host, 'notice.post', payload), (e) => e.code === -32004 && /Operator command required/.test(e.message))

  const first = await n.host.command(operator, 'notice.post', payload)
  assert.equal(first.created, true)
  assert.equal(first.deliveryId, 'gmail:2026-12-19:1')
  assert.deepEqual(first.channels, { inbox: 'delivered' })
  assert.ok(first.id)
  const stored = await n.host.command(operator, 'notice.read', { id: first.id })
  assert.equal(stored.source, 'gmail')
  assert.equal(stored.title, '新邮件提醒')
  assert.equal(stored.text, '收到一封重要邮件')
  assert.equal(stored.urgency, 'normal')
  assert.equal(stored.format, 'plain')
  assert.deepEqual(stored.channels, { inbox: 'delivered' })

  // 同 deliveryId 同内容幂等；不同内容报 -32602 delivery-id conflict。
  const replay = await n.host.command(operator, 'notice.post', { ...payload, urgency: 'normal', format: 'plain' })
  assert.deepEqual(replay, { id: first.id, deliveryId: first.deliveryId, created: false, channels: { inbox: 'delivered' } })
  await assert.rejects(
    n.host.command(operator, 'notice.post', { ...payload, text: '内容变了' }),
    (e) => e.code === -32602 && e.message === 'delivery-id conflict',
  )

  // 缺省 deliveryId 每次生成不同 post:<uuid>；标题 61..200 字允许输入并按 clipTitle 截 60。
  const longTitle = '标'.repeat(80)
  const a = await n.host.command(operator, 'notice.post', { source: 'bill', title: longTitle, text: '正文 A', urgency: 'urgent', format: 'markdown' })
  const b = await n.host.command(operator, 'notice.post', { source: 'bill', title: longTitle, text: '正文 A', urgency: 'urgent', format: 'markdown' })
  assert.match(a.deliveryId, /^post:/)
  assert.match(b.deliveryId, /^post:/)
  assert.notEqual(a.deliveryId, b.deliveryId)
  assert.equal(a.created, true)
  assert.equal(b.created, true)
  assert.equal((await n.host.command(operator, 'notice.read', { id: a.id })).title.length, 60)

  // 参数边界校验拒绝。
  for (const bad of [
    { source: '', title: 't', text: 'x' },
    { source: 's'.repeat(201), title: 't', text: 'x' },
    { source: 's', title: '', text: 'x' },
    { source: 's', title: 't'.repeat(201), text: 'x' },
    { source: 's', title: 't', text: '' },
    { source: 's', title: 't', text: 'x'.repeat(100001) },
    { source: 's', title: 't', text: 'x', urgency: 'high' },
    { source: 's', title: 't', text: 'x', format: 'html' },
    { source: 's', title: 't', text: 'x', deliveryId: 'd'.repeat(513) },
    { source: 's', title: 't', text: 'x', extra: 1 },
  ])
    await assert.rejects(n.host.command(operator, 'notice.post', bad), (e) => e.code === -32602)
})

test('assistant 种类任务：未启用助理时记 failed（assistant disabled）', async (t) => {
  const n = await node(t, { config: { automation: { enabled: true, tickMs: 300000 } } })
  await n.host.command(operator, 'job.set', {
    jobs: [{ id: 'assistant-check', title: '定时检查', rrule: RRULE, kind: 'assistant', run: { text: '检查状态' } }],
  })
  const { runId } = await n.host.command(operator, 'job.run', { id: 'assistant-check' })
  await n.ctx.meshAutomation.idle()
  const runs = await n.host.command(operator, 'job.runs', { id: 'assistant-check' })
  assert.equal(runs.items[0].runId, runId)
  assert.equal(runs.items[0].status, 'failed')
  assert.equal(runs.items[0].reason, 'assistant disabled')
  assert.equal((await n.host.command(operator, 'notice.list', {})).items.length, 0)
})

test('系统通知：开启自动化时写 Mesh 收件箱，同日通知幂等', async (t) => {
  const sample = { source: 'Agent Mesh', title: 'MCP gmail 登录已失效，需要重新登录', text: '请重新登录', urgency: 'urgent' }
  const { meshNotify } = (await node(t, { config: { automation: { enabled: true, tickMs: 300000 } } })).ctx
  const count = () => meshNotify.inbox.list({}).items.length
  assert.equal(meshNotify.tell(sample), true)
  assert.equal(count(), 1)
  const first = meshNotify.inbox.get(meshNotify.inbox.list({}).items[0].id)
  assert.equal(first.source, 'Agent Mesh')
  assert.equal(first.urgency, 'urgent')
  assert.equal(first.format, 'plain')
  assert.deepEqual(first.channels, { inbox: 'delivered' })
  assert.match(first.deliveryId, /^mesh-user:Agent Mesh:MCP gmail 登录已失效，需要重新登录:\d{4}-\d{2}-\d{2}$/)

  // 同一天同内容重复调用幂等，不新增条目。
  assert.equal(meshNotify.tell(sample), true)
  assert.equal(count(), 1)

  // 同一天同标题不同正文不报冲突，自动加序号后缀写入；再次重复第 2 条也幂等。
  const updated = { ...sample, text: '二次失效，请重新登录' }
  assert.equal(meshNotify.tell(updated), true)
  assert.equal(count(), 2)
  assert.equal(meshNotify.tell(updated), true)
  assert.equal(count(), 2)

  assert.equal((await node(t)).ctx.meshNotify.tell(sample), false)
})

test('系统通知发群并进收件箱，同内容不重发；没送达的记在回执里，不影响收件箱', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const sent = []
  const clock = { now: Date.parse('2026-12-24T01:00:00Z') }
  let answer = async () => ({ status: 'sent' })
  const notify = new NotifyService({
    store,
    config: { enabled: true, notices: { retentionDays: 30 }, runs: { retentionDays: 90 } },
    senders: new Map([['feishu', (message) => (sent.push(message), answer())]]),
    primary: null,
    peer: {},
    audit: () => {},
    now: () => clock.now,
  })
  const sample = { source: 'Agent Mesh', title: 'MCP gmail 登录已失效', text: '请重新登录', urgency: 'urgent' }
  const channels = () => store.all('automation-notices').map((n) => n.channels)
  assert.equal(notify.tell(sample), true)
  assert.deepEqual(channels(), [{ feishu: 'unknown', inbox: 'delivered' }], '先写收件箱，外投结果随后补上')
  await until(() => channels()[0].feishu === 'sent')
  assert.deepEqual(sent, [{ title: 'MCP gmail 登录已失效', text: '请重新登录', format: 'plain', from: 'Agent Mesh' }])
  notify.tell(sample)
  assert.deepEqual([sent.length, channels().length], [1, 1])

  // 渠道报失败或者抛错，都写进回执。
  answer = async () => ({ status: 'failed', error: 'down' })
  clock.now += 86400000
  notify.tell(sample)
  await until(() => channels().some((c) => c.feishu === 'failed'))
  answer = async () => {
    throw new Error('reset')
  }
  clock.now += 86400000
  assert.equal(notify.tell(sample), true)
  await until(() => sent.length === 3)
  assert.equal(channels().filter((c) => c.feishu === 'unknown').length, 1)
  assert.ok(channels().every((c) => c.inbox === 'delivered'))
})
