// provenance: synthetic — 临时 Mesh 节点、真实 HTTP /mesh、真实 stdio MCP 与真实 SQLite；只替换飞书直发。
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { definePlugin } from '@agent-mesh/host'
import { noticeId } from '../packages/collab/notify/lib/notices.js'
import { NOTIFY_RPC } from '../packages/collab/notify/lib/notify.js'
import { validateAutomation } from './config.mjs'
import { FEISHU_DIRECT, feishuSender } from './helpers/feishu-sender.mjs'
import { link, node, operator, rpc, until } from './helpers.mjs'

const host = { id: 'session', agentId: 'one', deliveryMode: 'manual-inbox' }
const input = { title: '测试标题', text: '正文机密', dedupeKey: 'report.1:2026-12_18' }
const topology = { role: 'primary', primary: null }
const automation = () => ({ enabled: true, tickMs: 300000, feishu: FEISHU_DIRECT, notify: {} })
const command = (mesh, args = input, scope = host) => mesh.host.command(scope, 'notify.send', args)
const audit = (mesh) => mesh.store.all('diagnostics').filter((r) => r.method === 'notify.send')

test('notify 配置只是开关：空对象通过，其他写法和未知键拒绝', () => {
  assert.deepEqual(validateAutomation(automation(), topology).notify, {})
  assert.throws(() => validateAutomation({ ...automation(), notify: null }, topology), /automation\.notify must be an object/)
  assert.throws(() => validateAutomation({ ...automation(), notify: { allow: ['test/one'] } }, topology), /automation\.notify\.allow is not supported/)
})

test('未启用或缺 notify 段报错，缺身份与伪造参数均不能发送', async (t) => {
  for (const opts of [{ enabled: false, notify: {} }, { enabled: true }]) {
    const mesh = await node(t, { config: { automation: opts } })
    await assert.rejects(command(mesh), { code: -32004, message: 'notify is not enabled' })
  }
  const { sent, extra } = feishuSender()
  const mesh = await node(t, { config: { automation: automation() }, extra })
  await assert.rejects(command(mesh, input, operator), /host identity/)
  await assert.rejects(command(mesh, { ...input, agent: 'one' }, { ...host, agentId: 'two' }), /Unknown argument agent/)
  assert.equal(sent.length, 0)
  assert.equal(mesh.ctx.meshNotify.inbox.list().items.length, 0)
  assert.equal(JSON.stringify(audit(mesh)).includes(input.text), false)
})

test('配置里未列名的任意宿主（含另一节点的 Agent）均可发送成功', async (t) => {
  const { sent, extra } = feishuSender()
  const main = await node(t, { config: { nodeId: 'main', alias: 'main', automation: automation() }, extra })
  const edge = await node(t, {
    config: {
      nodeId: 'edge',
      alias: 'edge',
      topology: { primary: 'main' },
      peers: { main: { alias: 'main', baseUrl: main.http.url, secretEnv: 'TEST_TOKEN' } },
    },
  })
  link(edge, 'main', main)
  link(main, 'peer-node', edge)

  const localRes = await command(main, { ...input, dedupeKey: 'local-any' }, { ...host, agentId: 'two' })
  assert.deepEqual(localRes, {
    noticeId: noticeId('agent:main/two:local-any'),
    deliveryId: 'agent:main/two:local-any',
    channels: { feishu: 'sent', inbox: 'delivered' },
  })
  const remoteRes = await command(edge, { ...input, dedupeKey: 'remote-any' }, { ...host, agentId: 'any-agent' })
  assert.deepEqual(remoteRes, {
    noticeId: noticeId('agent:peer-node/any-agent:remote-any'),
    deliveryId: 'agent:peer-node/any-agent:remote-any',
    channels: { feishu: 'sent', inbox: 'delivered' },
  })
  assert.equal(sent.length, 2)
})

test('校验字符边界、枚举与幂等键，无键每次生成新 id', async (t) => {
  const mesh = await node(t, { config: { automation: automation() }, extra: feishuSender().extra })
  for (const bad of [
    { title: '' },
    { text: '' },
    { title: '字'.repeat(61) },
    { text: '💬'.repeat(4001) },
    { format: 'html' },
    { urgency: 'high' },
    { dedupeKey: '' },
    { dedupeKey: 'x'.repeat(129) },
    { dedupeKey: 'bad/key' },
    { text: 2 },
    { urgency: null },
  ])
    await assert.rejects(command(mesh, { ...input, ...bad }), { code: -32602 })
  const result = await command(mesh, { title: '💬'.repeat(60), text: '💬'.repeat(4000), dedupeKey: 'x'.repeat(128) })
  assert.deepEqual(result.channels, { feishu: 'sent', inbox: 'delivered' })
  assert.equal('rate' in result, false)
  const noKey = { title: 't', text: 's' }
  assert.notEqual((await command(mesh, noKey)).deliveryId, (await command(mesh, noKey)).deliveryId)
})

test('先写收件箱再外投，过滤标题和正文中的 @，回执 sent / failed / unknown 均不重发，审计不含内容', async (t) => {
  const saved = []
  const { sent, extra } = feishuSender(async (_message, count) => {
    saved.push(mesh.ctx.meshNotify.inbox.list().items.length)
    if (count === 3) throw new Error('timeout 正文机密')
    return count === 1 ? { status: 'sent' } : { status: 'failed', error: '正文机密' }
  })
  const mesh = await node(t, { config: { automation: automation() }, extra })
  for (const [index, state] of ['sent', 'failed', 'unknown'].entries()) {
    const args = { title: '@所有人测试标题', text: '<at user_id="all">全体</at>正文机密@所有人<AT id=ou_demo></AT>', format: 'markdown', dedupeKey: state }
    const result = await command(mesh, args)
    const deliveryId = 'agent:test/one:' + state
    assert.deepEqual(result, { noticeId: noticeId(deliveryId), deliveryId, channels: { feishu: state, inbox: 'delivered' } })
    assert.deepEqual(await command(mesh, args), result)
    assert.equal(saved[index], index + 1)
    assert.deepEqual(sent[index], { title: '测试标题', text: '全体正文机密', format: 'markdown', from: 'test 上的 one' })
    const notice = await mesh.host.command(operator, 'notice.read', { id: result.noticeId })
    assert.equal(notice.source, 'agent:test/one')
    assert.equal(notice.channels.feishu, state)
    assert.equal(notice.text, '全体正文机密')
    assert.equal('notifyReceipt' in notice, false)
    assert.equal((await mesh.host.command(host, 'notice.read', { id: result.noticeId })).text, undefined)
  }
  assert.equal(sent.length, 3)
  const rows = audit(mesh)
  assert.equal(rows.length, 6)
  for (const result of ['sent', 'failed', 'unknown', 'replayed']) assert.ok(rows.some((r) => r.result === result && r.bytes > 0 && !('rate' in r)))
  assert.doesNotMatch(JSON.stringify(rows), /正文机密|测试标题|ou_demo/)
})

test('并发重放共享首次结果，内容或格式变化冲突', async (t) => {
  const gate = Promise.withResolvers()
  const { sent, extra } = feishuSender(() => gate.promise)
  const mesh = await node(t, { config: { automation: automation() }, extra })
  const first = command(mesh)
  const concurrent = command(mesh, { ...input, format: 'markdown', urgency: 'normal' })
  gate.resolve({ status: 'sent' })
  const expected = await first
  assert.deepEqual(await concurrent, expected)
  assert.equal(sent.length, 1)
  assert.equal((await command(mesh, { ...input, dedupeKey: 'next' })).channels.feishu, 'sent')
  assert.deepEqual(await command(mesh), expected)
  for (const changes of [{ title: '新标题' }, { text: '改动' }, { format: 'plain' }, { urgency: 'urgent' }, { text: input.text + '@所有人' }])
    await assert.rejects(command(mesh, { ...input, ...changes }), { code: -32602, message: 'delivery-id conflict' })
  assert.equal(sent.length, 2)
})

test('渠道包登记 noticeChannel 就能投递：通知、notice.post 和定时任务都认登记的标识', async (t) => {
  const pages = []
  const pager = definePlugin({
    name: 'fixture-pager',
    extensions: {
      noticeChannel: {
        id: 'pager',
        open: () => async (message) => {
          pages.push(message)
          return { status: 'sent' }
        },
      },
    },
  })
  const { sent, extra } = feishuSender()
  const mesh = await node(t, { config: { automation: automation() }, extra: [...extra, pager] })
  const all = { feishu: 'sent', pager: 'sent', inbox: 'delivered' }
  assert.deepEqual((await command(mesh)).channels, all)

  const post = (deliveryId, channels) =>
    mesh.host.command(operator, 'notice.post', { source: '巡检', title: '标题', text: '正文', deliveryId, ...(channels ? { channels } : {}) })
  assert.deepEqual((await post('default')).channels, { inbox: 'delivered' })
  assert.deepEqual((await post('one', ['pager'])).channels, { pager: 'sent', inbox: 'not_requested' })
  assert.deepEqual((await post('all', 'all')).channels, all)
  assert.deepEqual([sent.length, pages.length], [2, 3])

  const set = (channels) =>
    mesh.host.command(operator, 'job.set', {
      jobs: [
        {
          id: 'a',
          title: '任务',
          rrule: 'DTSTART;TZID=Asia/Shanghai:20261110T080000\nRRULE:FREQ=DAILY',
          kind: 'program',
          run: { node: 'test', command: 'true' },
          deliver: { channels },
        },
      ],
    })
  await set(['inbox', 'pager'])
  assert.deepEqual((await mesh.host.command(operator, 'job.show', { id: 'a' })).job.deliver.channels, ['pager', 'inbox'])
  await assert.rejects(set(['wechat']), /deliver\.channels\[0\]: must be one of feishu, pager, inbox/)
})

test('从节点经真实 HTTP /mesh 转发，主节点以认证的 peer 别名识别调用方，拒伪造且主节点不可达直接报错', async (t) => {
  const { sent, extra } = feishuSender()
  const main = await node(t, { config: { nodeId: 'main', alias: 'main', automation: automation() }, extra })
  const edge = await node(t, {
    config: {
      nodeId: 'edge',
      alias: 'claimed',
      topology: { primary: 'main' },
      peers: { main: { alias: 'main', baseUrl: main.http.url, secretEnv: 'TEST_TOKEN' } },
    },
  })
  link(edge, 'main', main)
  link(main, 'peer-node', edge)
  const rpcCalls = []
  const rawRpc = edge.host.peer.rpc.bind(edge.host.peer)
  t.mock.method(edge.host.peer, 'rpc', async (target, method, params, signal, maxBytes, timeoutMs) => {
    rpcCalls.push({ target, method, params })
    return rawRpc(target, method, params, signal, maxBytes, timeoutMs)
  })
  const result = await command(edge, { ...input, text: '【test/two】正文自称其他身份' })
  assert.deepEqual(
    rpcCalls.filter((c) => c.method === NOTIFY_RPC),
    [{ target: 'main', method: NOTIFY_RPC, params: { agent: 'one', args: { ...input, text: '【test/two】正文自称其他身份' } } }],
  )
  assert.equal(result.deliveryId, 'agent:peer-node/one:' + input.dedupeKey)
  assert.equal(main.ctx.meshNotify.inbox.get(result.noticeId).source, 'agent:peer-node/one')
  assert.equal(sent[0].from, 'peer-node 上的 one', '来源按认证的身份写，不看正文')
  assert.equal(edge.store.all('automation-notices').length, 0)
  assert.equal(audit(edge).at(-1).result, 'forwarded')
  assert.equal('rate' in audit(edge).at(-1), false)
  assert.doesNotMatch(JSON.stringify(audit(edge)), /正文自称|测试标题/)

  // 真实 HTTP /mesh 请求：伪造 node / caller 无效，错误 token 报 401，向从节点发 NOTIFY_RPC 被拒绝。
  const forged = await rpc(main, null, NOTIFY_RPC, {
    agent: 'one',
    node: 'forged',
    caller: 'test/one',
    args: { ...input, dedupeKey: 'wire-forged' },
  })
  assert.equal(forged.status, 200)
  assert.equal(forged.data.result.deliveryId, 'agent:peer-node/one:wire-forged')
  const unauth = await rpc(main, null, NOTIFY_RPC, { agent: 'one', args: input }, 'wrong-token')
  assert.equal(unauth.status, 401)
  const toSecondary = await rpc(edge, null, NOTIFY_RPC, { agent: 'one', args: input })
  assert.equal(toSecondary.data.error.code, -32004)
  await assert.rejects(main.host.nodeRpc('invalid', NOTIFY_RPC, { agent: 'one', args: input }), { code: -32004 })

  // 主节点不可达时直接返回错误，不在从节点落库排队。
  await main.http.close()
  await assert.rejects(command(edge, { ...input, dedupeKey: 'offline' }), { code: -32004, reason: 'PEER_UNREACHABLE' })
  assert.equal(edge.store.all('automation-notices').length, 0)
  assert.equal(sent.length, 2)
})

test('CLI 宿主身份通过 IPC 读取 --input 或 --text', async (t) => {
  const { sent, extra } = feishuSender()
  const mesh = await node(t, { config: { automation: automation() }, extra })
  const file = join(mesh.test.directory, 'message.txt')
  writeFileSync(file, input.text)
  const cli = (...args) =>
    promisify(execFile)(
      process.execPath,
      ['bin/agent-mesh.mjs', 'notify', 'send', '--host-file', join(mesh.config.stateDir, 'one-host.json'), '--title', input.title, ...args],
      { env: { ...process.env, MESH_SOCKET: mesh.socket } },
    )
  const result = JSON.parse((await cli('--input', file, '--markdown', '--urgency', 'urgent', '--dedupe-key', 'cli')).stdout)
  assert.deepEqual(result.channels, { feishu: 'sent', inbox: 'delivered' })
  assert.equal('rate' in result, false)
  assert.deepEqual(sent, [{ title: input.title, text: input.text, format: 'markdown', from: 'test 上的 one' }])
  assert.equal((await mesh.host.command(operator, 'notice.read', { id: result.noticeId })).urgency, 'urgent')
  await cli('--text', '第二条')
  await assert.rejects(cli('--text', 's', '--input', file), /exactly one/)
  await assert.rejects(cli(), /exactly one/)
  assert.equal(sent.length, 2)
})

test('MCP stdio agent_mesh_notify_user 端到端发送与冲突错误透传', async (t) => {
  const mesh = await node(t, { config: { automation: automation() }, extra: feishuSender().extra })
  const hostFile = join(mesh.config.stateDir, 'one-host.json')
  const child = spawn(process.execPath, ['bin/agent-mesh.mjs', 'mcp', '--host-file', hostFile], {
    env: { ...process.env, MESH_SOCKET: mesh.socket },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  const replies = new Map()
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += chunk
    for (;;) {
      const idx = buf.indexOf('\n')
      if (idx < 0) break
      const msg = JSON.parse(buf.slice(0, idx))
      buf = buf.slice(idx + 1)
      replies.set(msg.id, msg)
    }
  })
  const send = (id, method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n')
  send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  await until(() => replies.get(1))
  send(undefined, 'notifications/initialized')
  send(2, 'tools/list')
  const listed = (await until(() => replies.get(2))).result.tools
  const toolDef = listed.find((x) => x.name === 'agent_mesh_notify_user')
  assert.ok(toolDef)
  assert.deepEqual(toolDef.inputSchema.required, ['title', 'text'])

  send(3, 'tools/call', { name: 'agent_mesh_notify_user', arguments: { ...input, dedupeKey: 'mcp-1' } })
  const okReply = (await until(() => replies.get(3))).result
  assert.equal(okReply.isError, undefined)
  assert.equal(okReply.structuredContent.channels.feishu, 'sent')
  assert.equal('rate' in okReply.structuredContent, false)

  send(4, 'tools/call', { name: 'agent_mesh_notify_user', arguments: { ...input, text: '冲突内容', dedupeKey: 'mcp-1' } })
  const errReply = (await until(() => replies.get(4))).result
  assert.equal(errReply.isError, true)
  assert.match(errReply.content[0].text, /delivery-id conflict/)

  child.stdin.end()
  assert.equal(await new Promise((resolve) => child.once('close', resolve)), 0)
})
