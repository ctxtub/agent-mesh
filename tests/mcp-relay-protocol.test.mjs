// provenance: synthetic OAuth server and synthetic MCP upstream; no real service or token.
// 认证转发：新协议的请求头、上游报错、续期的临时故障与并发、取消。登录和范围见 mcp-auth-relay.test.mjs。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { mcpHeaders } from '../packages/collab/library/lib/mcp/request-headers.js'
import { runMcpRelay } from '../packages/collab/library/lib/mcp/runner.js'
import { loggedIn, outbound } from './helpers/mcp-oauth.mjs'
import { until } from './helpers.mjs'

const VERSION = 'io.modelcontextprotocol/protocolVersion'
const modern = (method, params = {}) => ({ method, params: { ...params, _meta: { [VERSION]: '2026-07-28' } } })
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
  return true
}
const deferred = () => {
  let resolve
  const promise = new Promise((done) => (resolve = done))
  return { promise, resolve }
}

test('新协议请求头：版本、方法、名称和标注过的参数；放不进头的值写成 Base64，旧消息不加', () => {
  assert.deepEqual(mcpHeaders(modern('tools/list')), { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' })
  assert.equal(mcpHeaders(modern('resources/read', { uri: 'file:///a b' }))['mcp-name'], 'file:///a b')
  assert.equal(mcpHeaders(modern('prompts/get', { name: 'p' }))['mcp-name'], 'p')
  for (const message of [{ method: 'tools/list' }, { method: 'tools/list', params: { _meta: {} } }, [modern('tools/list')], null])
    assert.deepEqual(mcpHeaders(message), {})

  const encoded = (text) => `=?base64?${Buffer.from(text).toString('base64')}?=`
  for (const name of ['中文', ' a', 'a ', 'a\nb', '=?base64?YQ==?='])
    assert.equal(mcpHeaders(modern('tools/call', { name }))['mcp-name'], encoded(name), JSON.stringify(name))

  const mark = (name, extra = {}) => ({ 'x-mcp-header': name, ...extra })
  const schema = {
    properties: {
      region: mark('Region'),
      count: mark('Count'),
      dry: mark('Dry-Run'),
      ratio: mark('Ratio'),
      list: mark('List'),
      none: mark('None'),
      absent: mark('Absent'),
      bad: mark('Bad Name'),
      nested: { properties: { id: mark('Nested-Id') } },
      items: { type: 'array', items: { properties: { id: mark('Item-Id') } } },
      plain: { type: 'string' },
    },
  }
  const args = { region: 'eu', count: 3, dry: false, ratio: 1.5, list: ['a'], none: null, bad: 'x', nested: { id: '号' }, items: [{ id: 'x' }], plain: 'x' }
  const headers = mcpHeaders(modern('tools/call', { name: 'search', arguments: args }), (tool) => tool === 'search' && schema)
  assert.deepEqual(headers, {
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': 'tools/call',
    'mcp-name': 'search',
    'mcp-param-region': 'eu',
    'mcp-param-count': '3',
    'mcp-param-dry-run': 'false',
    'mcp-param-nested-id': encoded('号'),
  })
  assert.equal(Object.keys(mcpHeaders(modern('tools/call', { name: 'other', arguments: args }), () => undefined)).length, 3)
})

test('转发：参数头取自缓存的工具清单；请求头对不上时原样报错并重取清单', { timeout: 20000 }, async (t) => {
  const { relay, state, library, name } = await loggedIn(t)
  await relay({ method: 'ping' })
  const plain = state.seen.at(-1).headers
  for (const header of ['mcp-method', 'mcp-name', 'mcp-protocol-version']) assert.equal(plain[header], undefined)

  let header = 'Old'
  state.handle = (message, res) => {
    if (message.method === 'tools/list') {
      const inputSchema = { type: 'object', properties: { q: { type: 'string', 'x-mcp-header': header } } }
      return json(res, 200, { jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'search', inputSchema }] } })
    }
    if (message.method !== 'tools/call') return false
    const right = state.seen.at(-1).headers[`mcp-param-${header.toLowerCase()}`] === 'x'
    if (right) return json(res, 200, { jsonrpc: '2.0', id: message.id, result: { content: [] } })
    return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32020, message: 'Header mismatch', data: { header } } })
  }
  const call = () => relay(modern('tools/call', { name: 'search', arguments: { q: 'x' } }))
  const lists = () => library.calls({ name, method: 'all' }).items.length
  // 缓存里的清单没有标注：第一次对不上，重取之后就对了。
  for (const next of ['Old', 'New']) {
    header = next
    const { messages } = await call()
    assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 1, error: { code: -32020, message: 'Header mismatch', data: { header } } }])
    await until(async () => 'result' in (await call()).messages[0], 5000)
  }
  assert.equal(state.seen.at(-1).headers['mcp-name'], 'search')
  assert.ok(lists() >= 5)
})

test('上游用非 2xx 回 JSON-RPC 错误时原样给宿主，别的报 HTTP 状态；长连接订阅直接拒绝', { timeout: 20000 }, async (t) => {
  const { relay, state, library, name } = await loggedIn(t)
  state.handle = (message, res) => {
    if (message.method === 'server/discover')
      return json(res, 400, { jsonrpc: '2.0', id: 'x', error: { code: -32022, message: 'Unsupported', data: { supported: ['2025-06-18'] } } })
    if (message.method === 'odd') return json(res, 400, { error: 'not json-rpc' })
    if (message.method === 'down') return json(res, 503, `busy ${'x'.repeat(5000)}`)
    return false
  }
  assert.deepEqual((await relay(modern('server/discover'))).messages, [
    { jsonrpc: '2.0', id: 1, error: { code: -32022, message: 'Unsupported', data: { supported: ['2025-06-18'] } } },
  ])
  await assert.rejects(relay({ method: 'odd' }), { code: -32004, message: /^HTTP 400 .*not json-rpc/ })
  await assert.rejects(relay({ method: 'down' }), (error) => /^HTTP 503 Service Unavailable: busy x+$/.test(error.message) && error.message.length < 2100)
  // 通知没有可以回复的 id，仍按 HTTP 错误报。
  await assert.rejects(relay({ id: undefined, method: 'server/discover' }), { message: /^HTTP 400/ })

  const before = state.seen.length
  assert.equal((await relay(modern('subscriptions/listen'))).messages[0].error.code, -32601)
  assert.equal(state.seen.length, before, '不发给上游')
  assert.deepEqual(
    library.calls({ name, method: 'all' }).items.map((row) => [row.method, row.reason, row.httpStatus, row.errorCode]),
    [
      ['subscriptions/listen', 'rpc-error', undefined, -32601],
      ['down', 'http-error', 503, -32004],
      ['odd', 'http-error', 400, -32004],
      ['server/discover', 'rpc-error', 400, -32022],
    ],
  )
})

test('续期碰上临时故障：报给调用方，不标记失效也不通知；令牌没到期时先用旧的', { timeout: 20000 }, async (t) => {
  const notices = []
  const { relay, state, store, token, patchToken, refreshes, library, name } = await loggedIn(t, {
    io: { ...outbound, notifyUser: async (notice) => notices.push(notice) },
  })
  let status = 503
  state.token = (form, res) => form.get('grant_type') === 'refresh_token' && status && json(res, status, { error: 'temporarily_unavailable' })
  for (status of [503, 429, 408]) {
    patchToken({ expiresAt: Date.now() - 1000 })
    await assert.rejects(relay({ method: 'ping' }), { code: -32004 }, `${status}`)
    assert.equal(token().refreshFailedAt, undefined)
  }
  assert.equal((await library.read(name)).authStatus, 'connected')
  assert.equal(library.calls({ name, method: 'all' }).items[0].reason, 'http-error')

  // 还有半分钟到期：这次续不上就先用着旧的。
  patchToken({ expiresAt: Date.now() + 30_000 })
  const before = refreshes()
  assert.equal((await relay({ method: 'ping' })).messages[0].result.echo, 'ping')
  assert.equal(refreshes() - before, 1)

  // 授权服务器恢复后，下一次调用自己续上。
  status = 0
  patchToken({ expiresAt: Date.now() - 1000 })
  assert.equal((await relay({ method: 'ping' })).messages[0].result.echo, 'ping')
  assert.deepEqual(notices, [])
  const ops = store.audits('mcp_audit').map(({ op }) => op)
  assert.ok(!ops.includes('refresh-failed') && !ops.includes('user-notified'))
})

test('没有续期令牌：用到过期为止，过期才算登录失效', { timeout: 20000 }, async (t) => {
  const notices = []
  const { relay, state, store, patchToken, library, name, refreshes } = await loggedIn(t, {
    io: { ...outbound, notifyUser: async (notice) => notices.push(notice) },
  })
  const status = async () => (await library.read(name)).authStatus
  const marked = () => store.audits('mcp_audit').filter(({ op }) => op === 'refresh-failed').length
  patchToken({ refreshToken: undefined, expiresAt: Date.now() + 60_000 })
  assert.equal((await relay({ method: 'ping' })).messages[0].result.echo, 'ping')
  assert.deepEqual([notices.length, refreshes()], [0, 0])

  // 还没到期就被拒绝：标记并通知一次。之后照样发给上游，恢复了就接着用。
  state.rejectAll = true
  for (let i = 0; i < 2; i++) await assert.rejects(relay({ method: 'tools/list' }), { message: /no refresh token/ })
  assert.deepEqual([notices.length, marked(), await status()], [1, 1, 'refresh-failed'])
  state.rejectAll = false
  await relay({ method: 'tools/list' })
  assert.equal(await status(), 'connected')

  patchToken({ expiresAt: Date.now() - 1000 })
  const sent = state.seen.length
  for (let i = 0; i < 2; i++) await assert.rejects(relay({ method: 'tools/list' }), { message: /no refresh token/ })
  assert.deepEqual([notices.length, marked(), await status()], [2, 2, 'refresh-failed'])
  assert.equal(state.seen.length, sent, '过期的令牌不再发给上游')
})

test('续期成功但上游仍不认，也算登录失效：只标记、只通知一次，要登录的请求成功后才清除', { timeout: 20000 }, async (t) => {
  const notices = []
  const { relay, state, store, library, token, name, login } = await loggedIn(t, {
    io: { ...outbound, notifyUser: async (notice) => notices.push(notice) },
  })
  const status = async () => (await library.read(name)).authStatus
  const list = () => relay({ method: 'tools/list' })
  state.rejectAll = true
  // 上游握手时不验令牌：握手成功不算恢复，不会每开一个会话就再通知一次。
  state.openHandshake = true
  for (let i = 0; i < 3; i++) {
    assert.ok((await relay({ method: 'initialize' })).messages[0].result)
    await assert.rejects(list(), { message: /HTTP 401/ })
  }
  assert.equal(notices.length, 1)
  assert.equal(await status(), 'refresh-failed')
  assert.equal(store.audits('mcp_audit').filter(({ op }) => op === 'refresh-failed').length, 1)

  state.rejectAll = false
  await list()
  assert.equal(await status(), 'connected')
  assert.equal(token().userNotifiedAt, undefined)

  // 恢复之后，或者重新登录之后再失效，是新的一次。
  state.rejectAll = true
  await assert.rejects(list())
  assert.equal(notices.length, 2)
  await login()
  await assert.rejects(list())
  assert.equal(notices.length, 3)
})

test('每天的检查发现登录失效，没人调用也通知一次', { timeout: 20000 }, async (t) => {
  const notices = []
  const { state, store, library, name } = await loggedIn(t, { io: { ...outbound, notifyUser: async (notice) => notices.push(notice) } })
  const { key, ...cached } = store.all('mcp-tools').find((row) => row.key.startsWith(`${name}@`))
  store.put('mcp-tools', key, { ...cached, checkedAt: new Date(Date.now() - 25 * 3600_000).toISOString() })
  state.valid.clear()
  state.refreshFails = true
  await library.tick()
  await until(() => notices.length === 1, 5000)
  assert.match(notices[0].title, /gmail 登录已失效/)
  await until(async () => (await library.read(name)).toolsError, 5000)
  assert.equal((await library.read(name)).authStatus, 'refresh-failed')
  assert.equal(notices.length, 1)
})

/** 续期停在半路，由测试放行。 */
function slowRefresh(state) {
  const gate = deferred()
  const started = deferred()
  state.token = async (form, res) => {
    if (form.get('grant_type') !== 'refresh_token') return false
    started.resolve()
    await gate.promise
    state.valid.add('synthetic-rotated')
    return json(res, 200, { access_token: 'synthetic-rotated', token_type: 'Bearer', expires_in: 3600, refresh_token: 'synthetic-refresh-2' })
  }
  return { started: started.promise, release: gate.resolve }
}

test('调用方取消只结束自己的等待：续期继续、别人照常，停机也等它写完', { timeout: 20000 }, async (t) => {
  const { relay, state, store, library, token, patchToken, refreshes, name } = await loggedIn(t)
  patchToken({ expiresAt: Date.now() - 1000 })
  const { started, release } = slowRefresh(state)
  const before = refreshes()
  const leaving = new AbortController()
  const canceled = relay({ method: 'ping' }, leaving.signal)
  const staying = relay({ method: 'ping' })
  await started
  leaving.abort()
  await assert.rejects(canceled)
  assert.equal(library.calls({ name, method: 'all' }).items[0].reason, 'canceled')

  let closed = false
  const closing = library.close().then(() => (closed = true))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(closed, false, '续期没写完不算停好')
  release()
  await closing
  await staying.catch(() => {})
  assert.equal(token().accessToken, 'synthetic-rotated')
  assert.equal(token().refreshToken, 'synthetic-refresh-2')
  assert.equal(token().refreshFailedAt, undefined)
  assert.equal(refreshes() - before, 1)
  assert.ok(!store.audits('mcp_audit').some(({ op }) => op === 'refresh-failed'))
})

test('续期期间用户重新登录或注销，以用户的操作为准', { timeout: 20000 }, async (t) => {
  const { relay, state, library, token, patchToken, path, login, name } = await loggedIn(t)
  patchToken({ expiresAt: Date.now() - 1000 })
  const first = slowRefresh(state)
  const during = relay({ method: 'ping' })
  await first.started
  await login()
  const relogged = token().accessToken
  assert.notEqual(relogged, 'synthetic-rotated')
  first.release()
  assert.equal((await during).messages[0].result.echo, 'ping')
  assert.equal(token().accessToken, relogged)
  assert.equal(state.seen.at(-1).auth, `Bearer ${relogged}`)

  patchToken({ expiresAt: Date.now() - 1000 })
  const second = slowRefresh(state)
  const orphan = relay({ method: 'ping' })
  await second.started
  await library.logout({ name }, {})
  second.release()
  await assert.rejects(orphan, { message: /requires login/ })
  assert.equal(existsSync(path), false, '注销后不会被续期写回来')
})

test('令牌文件写到一半时注销或重新登录，留下的是用户操作之后的样子', { timeout: 20000 }, async (t) => {
  let held
  const io = {
    ...outbound,
    writePrivate: async (path, data) => {
      const gate = held
      held = undefined
      gate?.entered.resolve()
      await gate?.open.promise
      await outbound.writePrivate(path, data)
    },
  }
  /** 停住下一次写文件，由测试放行。 */
  const holdWrite = () => {
    held = { entered: deferred(), open: deferred() }
    return held
  }
  const { relay, state, library, token, patchToken, path, login, name } = await loggedIn(t, { io })
  patchToken({ expiresAt: Date.now() - 1000 })
  const first = holdWrite()
  const orphan = relay({ method: 'ping' })
  await first.entered.promise
  const leaving = library.logout({ name }, {})
  await until(() => state.revoked.length === 1, 5000)
  first.open.resolve()
  assert.equal((await leaving).removed, true)
  await orphan
  assert.equal(existsSync(path), false, '注销后不会被续期写回来')

  await login()
  patchToken({ expiresAt: Date.now() - 1000 })
  const second = holdWrite()
  const during = relay({ method: 'ping' })
  await second.entered.promise
  const relogin = login()
  await until(() => state.tokenForms.at(-1).grant_type === 'authorization_code', 5000)
  second.open.resolve()
  await Promise.all([relogin, during])
  assert.equal(token().accessToken, `synthetic-access-${state.issued}`, '续期的结果没有盖掉新登录的')
})

/** 驱动 mcp-run 的转发模式，收集写给宿主的回复。 */
function relayProcess(call) {
  const input = new PassThrough()
  const output = new PassThrough()
  const replies = []
  output.on('data', (chunk) => replies.push(...String(chunk).trim().split('\n').map(JSON.parse)))
  const done = runMcpRelay('gmail', call, { input, output })
  return { replies, done, end: () => input.end(), send: (message) => input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
}

for (const legacy of [true, false])
  test(`宿主取消：立即中断那次转发，不再回复${legacy ? '，并把通知转给上游' : '；新协议不转发通知'}`, async () => {
    const seen = []
    const call = async ({ message }, signal) => {
      seen.push(message.method)
      if (message.method === 'initialize') return { messages: [{ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18' } }] }
      if (message.method !== 'tools/call') return { messages: message.id === undefined ? [] : [{ jsonrpc: '2.0', id: message.id, result: {} }] }
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('IPC request cancelled')), { once: true }))
    }
    const { replies, done, end, send } = relayProcess(call)
    if (legacy) {
      send({ id: 0, method: 'initialize' })
      await until(() => replies.length === 1, 5000)
      send({ method: 'notifications/initialized' })
    }
    send({ id: 'slow', method: 'tools/call' })
    await until(() => seen.includes('tools/call'), 5000)
    send({ method: 'notifications/cancelled', params: { requestId: 'slow' } })
    send({ method: 'notifications/cancelled', params: { requestId: 'unknown' } })
    send({ id: 'next', method: 'ping' })
    end()
    assert.equal(await done, 0)
    assert.deepEqual(
      replies.map(({ id }) => id),
      legacy ? [0, 'next'] : ['next'],
    )
    assert.equal(seen.filter((method) => method === 'notifications/cancelled').length, legacy ? 2 : 0)
  })
