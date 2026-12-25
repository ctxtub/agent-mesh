// provenance: synthetic — 假的 Access 公钥、假的守护命令和合成上游，不连网。
// 覆盖 MCP 公网入口：配置、准入、请求检查、两种后端、审计和停机。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { sessionTools } from '@agent-mesh/contracts/commands'
import { mcpPublic } from '@agent-mesh/infra/config'
import { MESH_BIN } from '@agent-mesh/infra/paths'
import { MeshError } from '@agent-mesh/kernel/errors'
import { hostConnection } from '../apps/cli/lib/session.js'
import { meshBackend, relayBackend, servePublicMcp } from '../packages/transport/transport-mcp/lib/index.js'
import { validateConfig } from './config.mjs'
import { AUD, freePort, jwkOf, makeToken, TEAM } from './helpers/access.mjs'
import { hostPlugins, node, tmpRoot, until } from './helpers.mjs'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ADDRESS = 'https://mcp.example.com/mcp'
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const ENTRY = { listen: '127.0.0.1:18090', url: ADDRESS, access: { teamDomain: TEAM, aud: AUD }, auditLog: '/var/log/x/audit.log' }

/** 起一个公网入口；rpc 发一条带凭证的 JSON-RPC 请求。 */
async function entry(t, backend, { auditLog = join(tmpRoot('mesh-mcp-public-'), 'log', 'audit.log'), ...options } = {}) {
  const port = await freePort()
  const server = await servePublicMcp({
    entry: { ...ENTRY, listen: `127.0.0.1:${port}`, auditLog },
    backend,
    fetchJwks: async () => ({ keys: [jwkOf(publicKey, 'k1')] }),
    ...options,
  })
  let closing
  const close = () => (closing ??= server.close())
  t.after(close)
  const origin = `http://127.0.0.1:${port}`
  const token = makeToken(privateKey)
  const post = (message, { headers, ...init } = {}) =>
    fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { ...HEADERS, 'cf-access-jwt-assertion': token, ...headers },
      body: typeof message === 'string' ? message : JSON.stringify(message),
      ...init,
    })
  const rpc = (method, params, init) => post({ jsonrpc: '2.0', id: 7, method, params }, init)
  const audit = () => {
    try {
      return readFileSync(auditLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    } catch {
      return []
    }
  }
  return { origin, post, rpc, audit, auditLog, close, last: async (count) => until(() => audit().length >= count && audit().at(-1), 5000) }
}

/** 事件流里的 JSON-RPC 消息。 */
const events = (text) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)))

/** 假守护：清单走真实的 sessionTools，其余命令交给 run。 */
const daemon = (run) => async (method, args, _timeoutMs, signal) =>
  method === 'session.info' ? { tools: sessionTools({ shellExec: false, requestInput: false }), instructions: '说明' } : run(method, args, signal)

test('mcp.public：只收回环监听、以 /mcp 结尾的 HTTPS 地址；身份文件只给 agent_mesh', () => {
  const mesh = { ...ENTRY, hostFile: '/etc/mesh/host.json' }
  assert.deepEqual(mcpPublic({ agent_mesh: mesh, memory: ENTRY }), { agent_mesh: mesh, memory: ENTRY })
  for (const [name, patch, pattern] of [
    ['agent_mesh', {}, /hostFile must be an absolute path/],
    ['agent_mesh', { hostFile: 'host.json' }, /hostFile must be an absolute path/],
    ['memory', { hostFile: '/etc/mesh/host.json' }, /hostFile is only for agent_mesh/],
    ['memory', { listen: '0.0.0.0:18090' }, /mcp\.public\.memory\.listen must be/],
    ['memory', { listen: '127.0.0.1:0' }, /mcp\.public\.memory\.listen port/],
    ['memory', { url: 'http://mcp.example.com/mcp' }, /https address ending in \/mcp/],
    ['memory', { url: 'https://mcp.example.com/' }, /https address ending in \/mcp/],
    ['memory', { url: 'https://mcp.example.com/mcp?x=1' }, /https address ending in \/mcp/],
    ['memory', { auditLog: 'audit.log' }, /auditLog must be an absolute path/],
    ['memory', { access: { teamDomain: 'example', aud: AUD } }, /access\.teamDomain/],
    ['memory', { access: { teamDomain: TEAM } }, /access\.aud/],
    ['memory', { access: { teamDomain: TEAM, aud: AUD, emails: [] } }, /access\.emails is not supported/],
    ['memory', { access: undefined }, /access must be an object/],
    ['memory', { enabled: true }, /enabled is not supported/],
    ['Memory', {}, /not a valid MCP name/],
  ])
    assert.throws(
      () => mcpPublic({ [name]: { ...ENTRY, ...patch } }),
      (error) => error.code === -32602 && pattern.test(error.message),
      JSON.stringify(patch),
    )
  const config = {
    schemaVersion: 'mesh.config/2',
    nodeId: 'node-public',
    alias: 'public',
    stateDir: '/tmp/state',
    agents: { one: { plugin: 'caller', connector: 'one' } },
    mcp: { public: { memory: ENTRY } },
  }
  assert.deepEqual(validateConfig(config, {}, { plugins: () => ({}) }).mcp.public, { memory: ENTRY })
  assert.throws(() => validateConfig({ ...config, mcp: { public: [] } }, {}, { plugins: () => ({}) }), /mcp\.public must be an object/)
})

test('准入：凭证不对一律 401 并指出元数据地址，只认请求头；公钥取不到回 503', async (t) => {
  const reached = []
  const { origin, post, rpc, audit } = await entry(t, meshBackend(daemon((method) => reached.push(method))))
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const good = makeToken(privateKey)
  for (const [headers, reason] of [
    [{ 'cf-access-jwt-assertion': '' }, 'missing'],
    [{ 'cf-access-jwt-assertion': '', cookie: `CF_Authorization=${good}` }, 'missing'],
    [{ 'cf-access-jwt-assertion': makeToken(other.privateKey) }, 'signature'],
    [{ 'cf-access-jwt-assertion': makeToken(privateKey, { alg: 'none' }) }, 'signature'],
    [{ 'cf-access-jwt-assertion': 'x.y.z' }, 'signature'],
    [{ 'cf-access-jwt-assertion': makeToken(privateKey, { aud: 'other' }) }, 'aud'],
    [{ 'cf-access-jwt-assertion': makeToken(privateKey, { iss: 'https://evil.example.com' }) }, 'issuer'],
    [{ 'cf-access-jwt-assertion': makeToken(privateKey, { exp: 1_700_000_000 }) }, 'expired'],
  ]) {
    const response = await rpc('tools/call', { name: 'agent_mesh_agents_list' }, { headers })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'unauthorized', reason })
    assert.equal(response.headers.get('www-authenticate'), 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"')
    const row = audit().at(-1)
    assert.deepEqual([row.caller, row.method, row.result, row.reason, row.status], ['unauthenticated', 'POST', 'denied', reason, 401])
  }
  assert.ok(!JSON.stringify(audit()).includes(good), '审计里没有令牌')
  // 没登录时用别的方法也先过准入。
  assert.equal((await post(undefined, { method: 'GET', body: undefined, headers: { 'cf-access-jwt-assertion': 'x' } })).status, 401)
  assert.deepEqual(reached, [])

  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const metadata = await fetch(origin + path)
    assert.equal(metadata.status, 200)
    assert.deepEqual(await metadata.json(), { resource: ADDRESS, authorization_servers: [`https://${TEAM}`], bearer_methods_supported: ['header'] })
    const wrong = await fetch(origin + path, { method: 'POST' })
    assert.deepEqual([wrong.status, wrong.headers.get('allow')], [405, 'GET'])
  }
  const lines = audit().length
  assert.equal((await fetch(`${origin}/`)).status, 404)
  assert.equal(audit().length, lines, '别的路径只进访问日志')

  const dark = await entry(t, meshBackend(daemon(() => {})), {
    fetchJwks: async () => {
      throw new Error('synthetic certs outage')
    },
  })
  const response = await dark.rpc('tools/list')
  assert.deepEqual([response.status, response.headers.get('www-authenticate')], [503, null])
  assert.deepEqual([dark.audit()[0].result, dark.audit()[0].reason], ['denied', 'jwks'])
})

test('请求检查：方法、类型、大小、格式和协议版本各有各的回应', async (t) => {
  const { post, rpc, audit } = await entry(t, meshBackend(daemon(() => ({ ok: true }))))
  const cases = [
    [() => post(undefined, { method: 'GET', body: undefined }), 405, -32000],
    [() => post(undefined, { method: 'DELETE', body: undefined }), 405, -32000],
    [() => rpc('tools/list', {}, { headers: { 'content-type': 'text/plain' } }), 415, -32000],
    [() => rpc('tools/list', {}, { headers: { accept: 'application/json' } }), 406, -32000],
    [() => rpc('tools/list', {}, { headers: { accept: '*/*' } }), 406, -32000],
    [() => post(`{"jsonrpc":"2.0","id":1,"method":"x","params":"${'x'.repeat(1024 * 1024)}"}`), 413, -32000],
    [() => post('{'), 400, -32700],
    [() => post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), 400, -32600],
    [() => post({ id: 1, method: 'ping' }), 400, -32600],
    [() => post({ jsonrpc: '2.0', id: 1, result: {} }), 400, -32600],
    [() => rpc('server/discover', {}, { headers: { 'mcp-protocol-version': '2026-07-28' } }), 400, -32000],
  ]
  for (const [send, status, code] of cases) {
    const response = await send()
    assert.equal(response.status, status)
    assert.equal((await response.json()).error.code, code)
  }
  assert.deepEqual(
    audit().map((row) => row.status),
    cases.map(([, status]) => status),
    '出错的请求都记',
  )
  assert.equal(audit()[0].caller, 'owner@example.com')

  // 握手、心跳和通知不记，其余的清单请求要记。
  const before = audit().length
  const init = await rpc('initialize', { protocolVersion: '2025-11-25' }, { headers: { 'content-type': 'application/json; charset=utf-8' } })
  assert.match(init.headers.get('content-type'), /application\/json/)
  const { result } = await init.json()
  assert.deepEqual([result.protocolVersion, result.serverInfo.name, result.instructions], ['2025-06-18', 'agent-mesh', '说明'])
  assert.deepEqual((await (await rpc('ping')).json()).result, {})
  const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.deepEqual([note.status, await note.text()], [202, ''])
  assert.equal(audit().length, before)
  const { tools } = (await (await rpc('tools/list')).json()).result
  assert.equal(tools.length, 22)
  assert.deepEqual([audit().at(-1).method, audit().at(-1).resultItems, audit().at(-1).result], ['tools/list', 22, 'ok'])
  assert.equal((await (await rpc('resources/list')).json()).error.code, -32601)
  assert.deepEqual([audit().at(-1).reason, audit().at(-1).error], ['rpc-error', 'Method not found'])
})

test('agent_mesh 的调用：马上开始回事件流并保活，审计只留参数摘要和结果大小', async (t) => {
  let release
  const calls = []
  const run = async (method, args) => {
    calls.push([method, args])
    if (method === 'task.wait') await new Promise((resolve) => (release = resolve))
    if (method === 'task.get') throw new MeshError(-32050, 'Peer cloud is unreachable', 'PEER_UNREACHABLE', { node: 'cloud' })
    return { items: [{ secret: 'synthetic-result' }, {}], state: 'completed' }
  }
  const { rpc, audit, last, auditLog } = await entry(t, meshBackend(daemon(run), 20))

  const response = await rpc('tools/call', { name: 'agent_mesh_task_wait', arguments: { ref: 'cloud:1' } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.getReader()
  let text = ''
  while (text.split(':\n\n').length < 4) text += new TextDecoder().decode((await reader.read()).value)
  assert.deepEqual(events(text), [], '还没有结果时只有注释行')
  release()
  for (let part = await reader.read(); !part.done; part = await reader.read()) text += new TextDecoder().decode(part.value)
  const [reply] = events(text)
  assert.equal(reply.id, 7)
  assert.equal(reply.result.structuredContent.state, 'completed')
  const waited = await last(1)
  assert.deepEqual(
    [waited.caller, waited.tool, waited.result, waited.reason, waited.resultItems, waited.status],
    ['owner@example.com', 'agent_mesh_task_wait', 'ok', null, 2, 200],
  )
  assert.equal(waited.resultBytes, Buffer.byteLength(JSON.stringify(reply.result)))
  assert.ok(waited.durationMs >= 40)

  const body = `第一行 token=abc123 ${'长'.repeat(200)}`
  await (await rpc('tools/call', { name: 'agent_mesh_task_send', arguments: { to: 'cloud/one', text: body, model: 'm', dedupeKey: 'k' } })).text()
  // 未登记的参数在这里就拒绝，不发给守护。
  assert.equal(calls.length, 1)
  await (await rpc('tools/call', { name: 'agent_mesh_task_send', arguments: { to: 'cloud/one', text: body, model: 'm' } })).text()
  assert.deepEqual(calls.at(-1)[1], { to: 'cloud/one', text: body, model: 'm' })
  const sent = await last(3)
  assert.equal(sent.target, 'cloud/one')
  assert.equal(sent.argsSummary.model, 'm')
  assert.equal(sent.argsSummary.text.length, body.length)
  assert.match(sent.argsSummary.text.preview, /^第一行 token=\[REDACTED\]/)
  assert.deepEqual([audit()[1].result, audit()[1].reason, audit()[1].argsSummary.dedupeKey], ['error', 'tool-error', '[REDACTED]'])

  const failed = events(await (await rpc('tools/call', { name: 'agent_mesh_task_get', arguments: { ref: 'cloud:1' } })).text())[0]
  assert.equal(failed.result.isError, true)
  assert.match(failed.result.content[0].text, /Peer cloud is unreachable\n\[PEER_UNREACHABLE\] node=cloud/)
  assert.match((await last(4)).error, /Peer cloud is unreachable/)

  // 没开通的工具按未知工具拒绝。
  const unknown = events(await (await rpc('tools/call', { name: 'agent_mesh_shell_exec', arguments: { to: 'cloud', command: 'id' } })).text())[0]
  assert.deepEqual([unknown.error.code, unknown.error.message], [-32602, 'Unknown tool'])
  assert.deepEqual([(await last(5)).reason, audit().at(-1).tool], ['rpc-error', 'agent_mesh_shell_exec'])

  assert.ok(!readFileSync(auditLog, 'utf8').includes('synthetic-result'), '不记结果全文')
  assert.equal(statSync(auditLog).mode & 0o777, 0o600)
})

test('客户端断开不取消调用，结果照样记；停机时先等一会儿再中断，中断的也记', async (t) => {
  const pending = new Map()
  const run = (method, args, signal) =>
    new Promise((resolve, reject) => {
      pending.set(args.ref, resolve)
      signal.addEventListener('abort', () => reject(new Error('IPC request cancelled')))
    })
  const { rpc, audit, last, close } = await entry(t, meshBackend(daemon(run), 20), { drainMs: 50 })
  const wait = (ref, init) => rpc('tools/call', { name: 'agent_mesh_task_wait', arguments: { ref } }, init)

  const leaving = new AbortController()
  await wait('gone', { signal: leaving.signal })
  await until(() => pending.has('gone'), 5000)
  leaving.abort()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(audit().length, 0, '调用还在进行')
  pending.get('gone')({ state: 'completed' })
  assert.deepEqual([(await last(1)).result, audit()[0].argsSummary], ['ok', { ref: 'gone' }])

  const held = await wait('held')
  await until(() => pending.has('held'), 5000)
  const closed = close()
  const [reply] = events(await held.text())
  assert.equal(reply.result.isError, true)
  assert.match(reply.result.content[0].text, /公网入口正在重启/)
  await closed
  assert.deepEqual([audit().length, audit()[1].result, audit()[1].reason], [2, 'error', 'tool-error'])
  await assert.rejects(wait('late'))
})

test('核对凭证时客户端就断开：照样收尾并记审计，停机不用等它；沿用的审计日志收紧到 0600', async (t) => {
  let answer
  const auditLog = join(tmpRoot('mesh-mcp-public-'), 'audit.log')
  writeFileSync(auditLog, `${JSON.stringify({ time: '2026-12-01T00:00:00.000Z' })}\n`, { mode: 0o644 })
  const { rpc, audit, last, close } = await entry(t, meshBackend(daemon(() => {})), {
    auditLog,
    fetchJwks: () => new Promise((resolve) => (answer = () => resolve({ keys: [jwkOf(publicKey, 'k1')] }))),
  })
  assert.equal(statSync(auditLog).mode & 0o777, 0o600)
  assert.equal(audit().length, 1, '以前的记录还在')

  const leaving = new AbortController()
  const gone = rpc('tools/list', {}, { signal: leaving.signal })
  await until(() => answer, 5000)
  leaving.abort()
  await assert.rejects(gone)
  await new Promise((resolve) => setTimeout(resolve, 50))
  answer()
  const row = await last(2)
  assert.deepEqual([row.caller, row.method, row.status], ['owner@example.com', 'POST', 400])
  const started = Date.now()
  await close()
  assert.ok(Date.now() - started < 2000)
})

/** 合成上游；handle 决定怎么回。 */
async function upstream(t, handle) {
  const seen = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
    handle(JSON.parse(seen.at(-1).body), res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${server.address().port}/mcp/`, seen }
}

test('其他名称原样转发：只带 MCP 要用的请求头，状态、会话号和事件流照旧；私人内容只留长度和哈希', async (t) => {
  const { url, seen } = await upstream(t, (message, res) => {
    if (message.id === undefined) return res.writeHead(202).end()
    if (message.method === 'server/discover')
      return res
        .writeHead(400, { 'content-type': 'application/json' })
        .end('{"jsonrpc":"2.0","id":"server-error","error":{"code":-32600,"message":"Unsupported"}}')
    res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1', 'x-internal': 'hidden', 'set-cookie': 'a=b' })
    res.write(': ping\n\n')
    const text = JSON.stringify({ results: [{ text: 'synthetic-memory' }, {}, {}] })
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } })}\n\n`)
  })
  let reads = 0
  const { rpc, post, audit, last, auditLog } = await entry(
    t,
    relayBackend('memory', () => {
      reads++
      return { url, timeoutMs: 5000 }
    }),
  )
  const params = { name: 'retain', arguments: { content: '短句', context: '家里的事'.repeat(30), tags: ['a'], query: '找 api_key: k-123', max_tokens: 10 } }
  const response = await rpc('tools/call', params, {
    headers: { 'mcp-protocol-version': '2025-06-18', 'mcp-session-id': 's0', cookie: 'c=d', authorization: 'Bearer secret-value' },
  })
  assert.equal(response.headers.get('mcp-session-id'), 's1')
  assert.equal(response.headers.get('x-internal'), null)
  assert.equal(response.headers.get('set-cookie'), null)
  assert.match(await response.text(), /^: ping\n\nevent: message\ndata: /)
  const { headers, body } = seen[0]
  assert.deepEqual([headers['mcp-protocol-version'], headers['mcp-session-id'], headers.accept], ['2025-06-18', 's0', HEADERS.accept])
  for (const name of ['cookie', 'authorization', 'cf-access-jwt-assertion']) assert.equal(headers[name], undefined, name)
  assert.equal(body, JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params }))

  const row = await last(1)
  assert.deepEqual([row.tool, row.target, row.resultItems, row.result], ['retain', null, 3, 'ok'])
  assert.deepEqual(row.argsSummary.content, { length: 2, sha256: row.argsSummary.content.sha256 })
  assert.match(row.argsSummary.content.sha256, /^[0-9a-f]{16}$/)
  assert.equal(row.argsSummary.context.length, 120)
  assert.deepEqual([row.argsSummary.tags, row.argsSummary.max_tokens, row.argsSummary.query], [['a'], 10, '找 api_key=[REDACTED]'])
  const log = readFileSync(auditLog, 'utf8')
  for (const secret of ['短句', '家里的事', 'k-123', 'synthetic-memory']) assert.ok(!log.includes(secret), secret)

  const discover = await rpc('server/discover', {})
  assert.deepEqual([discover.status, (await discover.json()).error.code], [400, -32600])
  assert.deepEqual([(await last(2)).status, audit()[1].reason, audit()[1].error], [400, 'http-error', 'Unsupported'])
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  assert.equal(audit().length, 2)
  assert.equal(reads, 3, '地址每次请求现读')
})

test('上游连不上或超时：说明原因，不带内网地址；事件流开始之后超时也有回应', async (t) => {
  const dead = await freePort()
  const refused = await entry(
    t,
    relayBackend('memory', () => ({ url: `http://127.0.0.1:${dead}/mcp/`, timeoutMs: 1000 })),
  )
  const call = (await (await refused.rpc('tools/call', { name: 'recall', arguments: {} })).json()).result
  assert.equal(call.isError, true)
  assert.equal(call.content[0].text, 'memory 暂时连不上（ECONNREFUSED），稍后再试。')
  const list = await (await refused.rpc('tools/list')).json()
  assert.deepEqual(list.error, { code: -32603, message: 'memory 暂时连不上（ECONNREFUSED），稍后再试。' })
  assert.equal((await refused.post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 502)
  assert.deepEqual(
    refused.audit().map((row) => [row.method, row.result, row.reason]),
    [
      ['tools/call', 'error', 'unreachable'],
      ['tools/list', 'error', 'unreachable'],
      ['notifications/initialized', 'error', 'unreachable'],
    ],
  )

  const { url } = await upstream(t, (_message, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': ping\n\n'))
  const slow = await entry(
    t,
    relayBackend('memory', () => ({ url, timeoutMs: 100 })),
  )
  const text = await (await slow.rpc('tools/call', { name: 'reflect', arguments: {} })).text()
  assert.match(events(text)[0].result.content[0].text, /^memory 没有在时限内回应/)
  assert.deepEqual([(await slow.last(1)).reason, slow.audit()[0].result], ['timeout', 'error'])

  const missing = await entry(
    t,
    relayBackend('memory', () => {
      throw Object.assign(new Error("ENOENT: no such file, lstat '/root/private'"), { code: 'ENOENT' })
    }),
  )
  assert.equal((await (await missing.rpc('tools/list')).json()).error.message, 'memory 暂时连不上（ENOENT），稍后再试。')
})

test('命令行：mcp-public 用配置里的宿主身份连守护，守护没起来也先监听；没配置的名称直接报错', async (t) => {
  const mesh = await node(t, { plugins: hostPlugins, agents: { one: { plugin: 'caller', connector: 'agent-mesh-mcp', shellExec: true } } })
  const hostFile = mesh.config.agents.one.hostFile ?? join(mesh.config.stateDir, 'one-host.json')
  const port = await freePort()
  const root = tmpRoot('mesh-mcp-public-cli-')
  const config = join(root, 'mesh.json')
  writeFileSync(
    config,
    JSON.stringify({ mcp: { public: { agent_mesh: { ...ENTRY, listen: `127.0.0.1:${port}`, auditLog: join(root, 'audit.log'), hostFile } } } }),
  )
  const run = (name) => {
    const child = spawn(process.execPath, [MESH_BIN, 'mcp-public', name, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => child.kill('SIGKILL'))
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', (chunk) => (output.stdout += chunk))
    child.stderr.on('data', (chunk) => (output.stderr += chunk))
    return { child, output, exited: new Promise((resolve) => child.once('exit', resolve)) }
  }
  const served = run('agent_mesh')
  await until(() => served.output.stdout.includes('\n'), 10000)
  assert.deepEqual(JSON.parse(served.output.stdout.split('\n')[0]), { ready: true, name: 'agent_mesh', url: ADDRESS, listen: `127.0.0.1:${port}` })
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST' })).status, 401)
  await until(() => / POST \/mcp 401 \d+ms\n/.test(served.output.stdout), 5000)
  served.child.kill('SIGTERM')
  assert.equal(await served.exited, 0)

  const other = run('memory')
  assert.notEqual(await other.exited, 0)
  assert.match(other.output.stderr, /mcp\.public\.memory is not configured/)

  // 连接断开后，下一条命令自动重连。
  const host = hostConnection({ 'host-file': hostFile, socket: mesh.socket }, 'test')
  t.after(() => host.close())
  assert.equal((await host.command('session.info')).agentId, 'one')
  const first = await host.peer()
  first.close()
  await once(first, 'close')
  assert.ok((await host.command('session.info')).tools.some(({ name }) => name === 'agent_mesh_shell_exec'))
})
