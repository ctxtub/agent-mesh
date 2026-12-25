// provenance: synthetic — fake daemon IPC testing /api/assistant boundaries.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { RpcPeer } from '@agent-mesh/infra/ipc'
import { MeshError } from '@agent-mesh/kernel/errors'
import { WebConsole } from '../apps/web/lib/index.js'
import { tmpRoot, until } from './helpers.mjs'

function raw(base, { method = 'GET', path = '/', headers = {}, body } = {}) {
  const target = new URL(base)
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: target.hostname, port: target.port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.once('error', reject)
    req.end(body)
  })
}

function createFakeDaemon(socket, onCommand) {
  const peers = new Set()
  const server = createServer((conn) => {
    const peer = new RpcPeer(conn, async (method, params) => {
      if (method === 'hello') return { nodeId: 'cloud-test' }
      return onCommand(method, params)
    })
    peers.add(peer)
    peer.once('close', () => peers.delete(peer))
  })
  return {
    server,
    peers,
    async start() {
      server.listen(socket)
      await once(server, 'listening')
    },
    async close() {
      for (const p of peers) p.close()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

test('standalone POST /api/assistant enforces origin/header/method/field whitelist and forwards 4 assistant commands', async (t) => {
  const root = tmpRoot()
  const socket = join(root, 'daemon.sock')
  writeFileSync(join(root, 'operator.json'), JSON.stringify({ token: 'x'.repeat(32) }), { mode: 0o600 })

  const calls = []
  let nextReply = {
    conversation: { busy: false, turns: [], nextBefore: null },
    board: { pending: [], running: [], done: { items: [], page: 1, pages: 1 } },
    actions: [],
  }
  let nextError = null
  const daemon = createFakeDaemon(socket, async (rpcMethod, params) => {
    calls.push({ rpcMethod, params })
    if (nextError) throw nextError
    return nextReply
  })
  await daemon.start()

  const web = await new WebConsole({ config: { stateDir: root, nodeId: 'cloud-test' }, port: 0, socket }).start()
  t.after(async () => {
    await web.close()
    await daemon.close()
  })
  await until(async () => (await (await fetch(`${web.url}healthz`)).json()).daemon === true)

  const origin = web.url.slice(0, -1)
  const goodHeaders = { origin, 'sec-fetch-site': 'same-origin', 'x-agent-mesh-console': 'assistant', 'content-type': 'application/json' }
  const post = (body, headers = goodHeaders) =>
    raw(web.url, { method: 'POST', path: '/api/assistant', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })

  // 1. 边界校验（403 / 415 / 400）均不触达守护
  const { origin: _omitOrigin, ...noOriginHeaders } = goodHeaders
  assert.equal((await post({ method: 'assistant.view' }, noOriginHeaders)).status, 403)
  assert.equal((await post({ method: 'assistant.view' }, { origin, 'content-type': 'application/json' })).status, 403)
  assert.equal((await post({ method: 'assistant.view' }, { ...goodHeaders, 'x-agent-mesh-console': 'login' })).status, 403)
  assert.equal((await post({ method: 'assistant.view' }, { ...goodHeaders, 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post({ method: 'assistant.view' }, { ...goodHeaders, origin: 'https://evil.example' })).status, 403)
  assert.equal((await post({ method: 'assistant.view' }, { ...goodHeaders, host: 'evil.example' })).status, 403)
  assert.equal((await post({ method: 'assistant.view' }, { ...goodHeaders, 'content-type': 'text/plain' })).status, 415)
  assert.equal((await post('not-json')).status, 400)
  assert.equal((await post(' '.repeat(262145))).status, 400)

  // 2. 白名单校验：非白名单 method 和多余/非法字段一律 400，且不触达守护
  const rejectedPayloads = [
    { method: 'console.query', args: { section: 'info' } },
    { method: 'task.send', args: { text: 'hi' } },
    { method: 'mcp.login', args: { name: 'gmail' } },
    { method: 'assistant.view', args: {}, extra: true },
    { method: 'assistant.view', args: { unknownField: 1 } },
    { method: 'assistant.view', args: { page: 0 } },
    { method: 'assistant.view', args: { panel: 'unknown' } },
    { method: 'assistant.view', args: { id: 'n-1' } },
    { method: 'assistant.view', args: { panel: 'todos', id: 't-1' } },
    { method: 'assistant.view', args: { panel: 'inbox', id: '   ' } },
    { method: 'notice.post', args: { source: 'x', title: 't', text: 'b' } },
    { method: 'assistant.turn', args: { text: '   ' } },
    { method: 'assistant.turn', args: { text: 'hi', origin: 'system' } },
    { method: 'assistant.turn', args: { text: 'hi', channel: { kind: 'wechat', ref: 'fake' } } },
    { method: 'assistant.turn', args: { text: '', attachments: [] } },
    { method: 'assistant.turn', args: { text: 'hi', attachments: Array(7).fill('a') } },
    { method: 'assistant.turn.stop', args: {} },
    { method: 'assistant.upload', args: { offset: 0, data: 'AA==', path: '/etc/passwd' } },
    { method: 'assistant.view', args: { outcome: 'other' } },
    { method: 'assistant.view', args: { panel: 'logs', level: 'debug' } },
    { method: 'assistant.view', args: { panel: 'todos', level: 'error' } },
    { method: 'assistant.answer', args: { actionId: 'a1', answers: {} } },
    { method: 'assistant.answer', args: { actionId: 'a1', answers: { q1: { approve: true, extra: 1 } } } },
    { method: 'assistant.answer', args: { actionId: 'a1', answers: { q1: 123 } } },
    { method: 'assistant.work.stop', args: { workId: '' } },
    { method: 'assistant.work.stop', args: { workId: 'w1', force: true } },
  ]
  for (const payload of rejectedPayloads) {
    const res = await post(payload)
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`)
  }
  assert.equal(calls.length, 0, 'rejected requests must never reach daemon')

  // 3. 四条允许命令正常转发（operator command），不新增任何方法

  const viewRes = await post({ method: 'assistant.view', args: { before: 't-10', page: 2 } })
  assert.equal(viewRes.status, 200)
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.view', args: { before: 't-10', page: 2 } } })

  const panelRes = await post({ method: 'assistant.view', args: { panel: 'inbox', id: 'notice-1', page: 1 } })
  assert.equal(panelRes.status, 200)
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.view', args: { panel: 'inbox', id: 'notice-1', page: 1 } } })

  const settingsRes = await post({ method: 'assistant.view', args: { panel: 'settings' } })
  assert.equal(settingsRes.status, 200)
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.view', args: { panel: 'settings' } } })

  nextReply = { turnId: 'turn-1' }
  const turnRes = await post({ method: 'assistant.turn', args: { text: '帮我看一下磁盘空间' } })
  assert.equal(turnRes.status, 200)
  assert.deepEqual(JSON.parse(turnRes.body), { turnId: 'turn-1' })
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.turn', args: { text: '帮我看一下磁盘空间' } } })

  nextReply = { id: 'u' }
  const data = Buffer.alloc(180 * 1024).toString('base64')
  for (const payload of [
    { method: 'assistant.upload', args: { name: 'a.png', size: 9, offset: 0, data } },
    { method: 'assistant.turn', args: { text: '', attachments: ['u'] } },
    { method: 'assistant.turn.stop', args: { turnId: 'turn-1' } },
    { method: 'assistant.view', args: { outcome: 'failed' } },
    { method: 'assistant.view', args: { outcome: 'canceled' } },
    { method: 'assistant.view', args: { panel: 'logs' } },
    ...['error', 'warn', 'info'].map((level) => ({ method: 'assistant.view', args: { panel: 'logs', level, page: 2 } })),
  ]) {
    assert.equal((await post(payload)).status, 200, payload.method)
    assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: payload })
  }

  // 附件用 GET 取，图片和下载链接发不出自定义头；别的网站引用时拒绝。
  nextReply = { name: 'a.png', type: 'image/png', size: 3, data: Buffer.from('abc').toString('base64') }
  const file = (headers, query = 'turn=t1&file=f1') => raw(web.url, { path: `/api/assistant/file?${query}`, headers })
  assert.deepEqual(await file({ 'sec-fetch-site': 'same-origin' }), { status: 200, body: 'abc' })
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.file', args: { turnId: 't1', fileId: 'f1', offset: 0 } } })
  const before = calls.length
  for (const site of ['cross-site', 'same-site']) assert.equal((await file({ 'sec-fetch-site': site })).status, 403)
  assert.equal((await file({ host: 'evil.example' })).status, 403)
  assert.equal((await file({}, 'turn=t1')).status, 400)
  assert.equal(calls.length, before)

  nextReply = { ok: true }
  const ansPayload = {
    actionId: 'act-1',
    answers: {
      q1: 'opt-a',
      q2: ['m1', 'm2'],
      q3: { approve: false, reason: '暂不执行' },
    },
  }
  const ansRes = await post({ method: 'assistant.answer', args: ansPayload })
  assert.equal(ansRes.status, 200)
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.answer', args: ansPayload } })

  const stopRes = await post({ method: 'assistant.work.stop', args: { workId: 'w-9' } })
  assert.equal(stopRes.status, 200)
  assert.deepEqual(calls.at(-1), { rpcMethod: 'command', params: { method: 'assistant.work.stop', args: { workId: 'w-9' } } })

  // 4. 守护返回 -32004 时透传 code:-32004，供前端隐藏「助理」导航分组
  nextError = new MeshError(-32004, 'Assistant is not enabled')
  const disabledRes = await post({ method: 'assistant.view' })
  assert.equal(disabledRes.status, 400)
  assert.deepEqual(JSON.parse(disabledRes.body), { error: 'Assistant is not enabled', code: -32004 })
  nextError = null

  // 5. 守护断连返回 400
  for (const p of daemon.peers) p.close()
  await until(() => !web.peer)
  const offlineRes = await post({ method: 'assistant.view' })
  assert.equal(offlineRes.status, 400)
  assert.deepEqual(JSON.parse(offlineRes.body), { error: 'Mesh daemon is not connected' })
})

test('POST /api/assistant 原样透传公开 dispatchStatus，不注入或改写字段', async (t) => {
  const root = tmpRoot()
  const socket = join(root, 'daemon.sock')
  writeFileSync(join(root, 'operator.json'), JSON.stringify({ token: 'x'.repeat(32) }), { mode: 0o600 })

  const pendingWork = {
    id: 'w-pending',
    title: '待核对任务',
    brief: '说明',
    state: 'unknown',
    createdAt: 1,
    updatedAt: 2,
    conclusion: '派发待核对：尚未确认任务是否已派发，请勿重复提交',
    taskId: undefined,
    timeline: [],
    dispatchStatus: 'verifying',
  }
  const runningWork = {
    id: 'w-running',
    title: '已受理任务',
    brief: '说明',
    state: 'running',
    createdAt: 3,
    updatedAt: 4,
    conclusion: undefined,
    taskId: 'task-running',
    timeline: [],
    dispatchStatus: 'accepted',
  }
  const doneWork = {
    id: 'w-unsubmitted',
    title: '未提交任务',
    brief: '说明',
    state: 'failed',
    createdAt: 5,
    updatedAt: 6,
    conclusion: '未派发，可重新提交',
    taskId: undefined,
    timeline: [],
    dispatchStatus: 'not-submitted',
  }
  const plainWork = { id: 'w-plain', title: '没有派发状态的任务', brief: '说明', state: 'waiting', createdAt: 7, updatedAt: 8, timeline: [] }
  const reply = {
    conversation: { busy: false, turns: [], nextBefore: null },
    board: {
      pending: [pendingWork, plainWork],
      running: [runningWork],
      done: { items: [doneWork], page: 1, pages: 1 },
    },
    actions: [],
  }
  const daemon = createFakeDaemon(socket, async () => reply)
  await daemon.start()

  const web = await new WebConsole({ config: { stateDir: root, nodeId: 'cloud-test' }, port: 0, socket }).start()
  t.after(async () => {
    await web.close()
    await daemon.close()
  })
  await until(async () => (await (await fetch(`${web.url}healthz`)).json()).daemon === true)
  const origin = web.url.slice(0, -1)
  const res = await raw(web.url, {
    method: 'POST',
    path: '/api/assistant',
    headers: { origin, 'sec-fetch-site': 'same-origin', 'x-agent-mesh-console': 'assistant', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'assistant.view', args: {} }),
  })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.board.pending[0].dispatchStatus, 'verifying')
  assert.equal(body.board.running[0].dispatchStatus, 'accepted')
  assert.equal(body.board.done.items[0].dispatchStatus, 'not-submitted')
  // 没有派发状态的不补字段
  assert.equal(Object.hasOwn(body.board.pending[1], 'dispatchStatus'), false)
  // 公开响应不包含内部元数据，转发层也不额外注入
  const text = JSON.stringify(body)
  for (const key of ['"dispatch"', 'delegationRef', 'operationKey', '"delegation:']) {
    assert.equal(text.includes(key), false, `响应不得包含 ${key}`)
  }
  assert.deepEqual(body, JSON.parse(JSON.stringify(reply)))
})
