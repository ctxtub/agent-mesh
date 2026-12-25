import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { fetchOutbound, readBody } from '@agent-mesh/infra/http'
import { MESH_BIN } from '@agent-mesh/infra/paths'
import { Store } from '@agent-mesh/store'
import { McpCallLog } from '../packages/collab/library/lib/io/call-log.js'
import { McpLibrary } from '../packages/collab/library/lib/mcp/library.js'
import { parseDefinition } from '../packages/collab/library/lib/mcp/package.js'
import { screenReplies, screenRequest, toolAllowed } from '../packages/collab/library/lib/mcp/tool-policy.js'
import { tmpRoot, until } from './helpers.mjs'

// provenance: synthetic MCP upstream and token endpoint; tool names, keys and tokens are test constants.
const outbound = {
  fetch: (url, init) => fetchOutbound(url, init),
  readBody,
  writePrivate: (path, data) => atomicWrite(path, data, { mode: 0o600 }),
}
const TOOLS = ['search', 'read', 'send', 'delete'].map((name) => ({ name, inputSchema: { type: 'object' } }))

async function upstream(t) {
  const state = { calls: [], refreshes: 0, refreshOk: true, valid: new Set(['synthetic-access-0']) }
  const reply = (message) => {
    if (message.method === 'initialize')
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
      }
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } }
    if (message.method === 'tools/call') state.calls.push(message.params.name)
    return { jsonrpc: '2.0', id: message.id, result: { echo: message.params?.name ?? message.method } }
  }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/token') {
      state.refreshes += 1
      if (!state.refreshOk) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end('{"error":"invalid_grant"}')
      }
      const access = `synthetic-access-${state.refreshes}`
      state.valid.add(access)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ access_token: access, token_type: 'Bearer', expires_in: 3600 }))
    }
    const ok =
      url.pathname === '/static'
        ? req.headers['x-api-key'] === 'synthetic-static-key'
        : state.valid.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))
    if (!ok) {
      res.writeHead(401)
      return res.end()
    }
    const message = JSON.parse(body)
    const items = (Array.isArray(message) ? message : [message]).filter((m) => m.id !== undefined).map(reply)
    if (!items.length) {
      res.writeHead(202)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'synthetic-session' })
    res.end(JSON.stringify(Array.isArray(message) ? items : items[0]))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { origin: `http://127.0.0.1:${server.address().port}`, state }
}

function fixture(t) {
  const root = tmpRoot()
  const store = new Store(':memory:')
  const config = { nodeId: 'mesh-test', alias: 'local', stateDir: root, mcp: { nodeDir: join(root, 'node-mcps'), targets: [] } }
  const library = new McpLibrary(
    config,
    store,
    null,
    MESH_BIN,
    () => undefined,
    undefined,
    '5.9.0',
    () => undefined,
    undefined,
    outbound,
    undefined,
    new McpCallLog(config),
  )
  t.after(async () => {
    await library.close()
    store.close()
  })
  return { library, root, store }
}

async function publish(library, root, definition, secret) {
  const dir = join(root, `package-${definition.name}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify(definition))
  if (secret !== undefined) writeFileSync(join(dir, '.env'), secret, { mode: 0o600 })
  return library.update({ name: definition.name, sourcePath: dir, meshIds: ['local'], agentIds: ['local/claude'] })
}

const staticDefinition = (origin, tools) => ({
  name: 'static',
  transport: 'http',
  auth: 'env',
  url: `${origin}/static`,
  headers: { 'X-Api-Key': '${API_KEY}' },
  tools,
})

test('tools 策略校验：只收 allow/deny 工具名数组，只允许认证转发类 MCP', () => {
  const env = (tools) => JSON.stringify({ name: 'x', transport: 'http', auth: 'env', url: 'https://e.example/mcp', headers: { A: '${K}' }, tools })
  assert.deepEqual(parseDefinition(env({ allow: ['a', 'a', 'b'], deny: ['b'] }), 'x').tools, { allow: ['a', 'b'], deny: ['b'] })
  for (const bad of [[], {}, { allow: 'a' }, { allow: [1] }, { allow: ['a b'] }, { extra: [] }]) {
    assert.throws(() => parseDefinition(env(bad), 'x'), { code: -32602 }, JSON.stringify(bad))
  }
  assert.throws(
    () => parseDefinition(JSON.stringify({ name: 'x', transport: 'http', url: 'https://e.example/mcp', tools: { allow: ['a'] } }), 'x'),
    /need auth env or oauth/,
  )
  assert.throws(() => parseDefinition(JSON.stringify({ name: 'x', transport: 'stdio', command: 'x', tools: { deny: ['a'] } }), 'x'), /need auth env or oauth/)
  assert.equal(toolAllowed({ allow: ['a'], deny: ['a'] }, 'a'), false)
  assert.equal(toolAllowed({ deny: ['a'] }, 'b'), true)
  assert.equal(toolAllowed(undefined, 'anything'), true)
})

test('screenRequest/screenReplies：批量里只拦不允许的调用，tools/list 回复按 id 过滤', () => {
  const policy = { allow: ['search'] }
  const s = screenRequest(policy, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send' } },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'send' } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search' } },
  ])
  assert.deepEqual(
    s.forward.map((m) => m.id),
    [1, 3],
  )
  assert.deepEqual(
    s.denied.map((m) => [m.id, m.error.code]),
    [[2, -32601]],
  )
  const replies = screenReplies(policy, s.listIds, [
    { jsonrpc: '2.0', id: 1, result: { tools: TOOLS } },
    { jsonrpc: '2.0', id: 9, result: { tools: TOOLS } },
  ])
  assert.deepEqual(
    replies[0].result.tools.map((x) => x.name),
    ['search'],
  )
  assert.equal(replies[1].result.tools.length, 4)
  assert.equal(screenRequest(policy, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'delete' } }).forward, undefined)
})

test('转发按策略过滤 tools/list、拒绝不允许的 tools/call 且不碰上游，详情与列表只算允许的工具', { timeout: 10000 }, async (t) => {
  const { origin, state } = await upstream(t)
  const { library, root, store } = fixture(t)
  await publish(library, root, staticDefinition(origin, { allow: ['search', 'read', 'send'], deny: ['send'] }), 'API_KEY=synthetic-static-key\n')
  const detail = await until(async () => {
    const d = await library.read('static')
    return d.tools?.length && d
  })
  assert.deepEqual(
    detail.tools.map((x) => x.name),
    ['search', 'read'],
  )
  assert.deepEqual(detail.blockedTools, ['send', 'delete'])
  assert.equal(library.listLocal().items.find((i) => i.name === 'static').toolCount, 2)

  const listed = await library.relay({ name: 'static', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }, 'claude')
  assert.deepEqual(
    listed.messages[0].result.tools.map((x) => x.name),
    ['search', 'read'],
  )

  const denied = await library.relay(
    { name: 'static', message: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete', arguments: {} } } },
    'claude',
  )
  assert.equal(denied.messages[0].error.code, -32601)
  assert.match(denied.messages[0].error.message, /delete is not allowed/)
  assert.deepEqual(state.calls, [])

  const mixed = await library.relay(
    {
      name: 'static',
      message: [
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search' } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'send' } },
      ],
    },
    'claude',
  )
  assert.deepEqual(
    mixed.messages.map((m) => [m.id, m.result?.echo ?? m.error.code]),
    [
      [3, 'search'],
      [4, -32601],
    ],
  )
  assert.deepEqual(state.calls, ['search'])
  const audits = store.db.prepare("SELECT op FROM mcp_audit WHERE op = 'tool-denied'").all()
  assert.equal(audits.length, 0)
  const calls = library.calls({ name: 'static' })
  assert.equal(calls.total, 3)
  const blocked = calls.items.filter((r) => r.outcome === 'denied')
  assert.deepEqual(blocked.map((r) => r.tool).sort(), ['delete', 'send'])
  assert.ok(blocked.every((r) => r.reason === 'tool-not-allowed' && !('httpStatus' in r) && !('errorCode' in r)))
  assert.equal(calls.items.find((r) => r.tool === 'search').outcome, 'ok')
})

test('oauth MCP 每天续期探测一次：成功刷新令牌，失败标成 refresh-failed', { timeout: 15000 }, async (t) => {
  const { origin, state } = await upstream(t)
  const { library, root, store } = fixture(t)
  const realNow = Date.now.bind(Date)
  let offset = 0
  t.mock.method(Date, 'now', () => realNow() + offset)
  const definition = {
    name: 'mail',
    transport: 'http',
    auth: 'oauth',
    url: `${origin}/mcp`,
    oauth: {
      clientId: 'synthetic-client',
      scopes: ['read'],
      redirectUri: 'http://127.0.0.1:53999/callback',
      authorizationEndpoint: `${origin}/authorize`,
      tokenEndpoint: `${origin}/token`,
    },
  }
  const writeToken = (fields = {}) =>
    outbound.writePrivate(
      library.credentials.tokenPath('mail'),
      JSON.stringify({
        accessToken: 'synthetic-access-0',
        tokenType: 'Bearer',
        refreshToken: 'synthetic-refresh',
        expiresAt: Date.now() + 3_600_000,
        tokenEndpoint: `${origin}/token`,
        obtainedAt: Date.now(),
        ...fields,
      }),
    )
  mkdirSync(library.credentials.dir, { recursive: true, mode: 0o700 })
  await writeToken()
  await publish(library, root, definition)
  const version = library.listLocal().items[0].version
  const key = `mail@${version}`
  await until(() => store.get('mcp-tools', key)?.tools?.length)

  // 一天内的缓存不触发续期探测
  const fresh = store.get('mcp-tools', key).checkedAt
  await library.tick()
  assert.equal(store.get('mcp-tools', key).checkedAt, fresh)

  // 缓存满一天、令牌已过期：重新探测并刷新一次
  offset += 2 * 3_600_000
  const dayAgo = new Date(Date.now() - 25 * 3_600_000).toISOString()
  store.put('mcp-tools', key, { tools: TOOLS, checkedAt: dayAgo })
  await writeToken({ expiresAt: Date.now() - 1000 })
  await library.tick()
  await until(() => store.get('mcp-tools', key).checkedAt !== dayAgo)
  assert.equal(state.refreshes, 1)
  assert.equal(library.listLocal().items[0].authStatus, 'connected')

  // 续期失败：状态变 refresh-failed，控制台按它提醒重新登录
  state.refreshOk = false
  store.put('mcp-tools', key, { tools: TOOLS, checkedAt: dayAgo })
  await writeToken({ expiresAt: Date.now() - 1000 })
  offset += 2 * 3_600_000
  const before = state.refreshes
  await library.tick()
  // 到期续期失败后再主动续期一次，两次都失败探测才记错误。
  await until(() => store.get('mcp-tools', key).checkedAt !== dayAgo)
  assert.equal(library.listLocal().items[0].authStatus, 'refresh-failed')
  assert.match(store.get('mcp-tools', key).error ?? '', /refresh/i)
  assert.equal(state.refreshes - before, 2)
})
