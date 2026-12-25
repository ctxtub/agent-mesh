import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { MESH_BIN } from '@agent-mesh/infra/paths'
import { sseMessages } from '@agent-mesh/infra/sse'
import { Store } from '@agent-mesh/store'
import { parseLibraryCommand } from '../apps/cli/lib/library.js'
import { McpLibrary } from '../packages/collab/library/lib/mcp/library.js'
import { HOST_FILE_PLACEHOLDER, hostTransport, launchEntry, parseDefinition } from '../packages/collab/library/lib/mcp/package.js'
import { runMcpRelay } from '../packages/collab/library/lib/mcp/runner.js'
import { approve, fakeServer, fixture, oauthDefinition, outbound, publish, REDIRECT } from './helpers/mcp-oauth.mjs'
import { link, node, operator, tmpRoot, until } from './helpers.mjs'

test('认证定义校验：头必须引用 .env，oauth 回调限回环、密钥限引用、端点限 HTTPS', () => {
  const parse = (definition, name) => parseDefinition(JSON.stringify(definition), name)
  const ok = parse(oauthDefinition('gmail', 'https://example.invalid'), 'gmail')
  assert.equal(ok.auth, 'oauth')
  assert.equal(
    parse({ name: 'n', transport: 'http', auth: 'env', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } }, 'n').auth,
    'env',
  )
  const bad = [
    { name: 'n', transport: 'http', auth: 'env', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer literal' } },
    { name: 'n', transport: 'http', auth: 'env', url: 'https://example.invalid/mcp', headers: { Host: '${TOKEN}' } },
    { name: 'n', transport: 'stdio', auth: 'env', command: '/bin/cat', headers: { A: '${B}' } },
    oauthDefinition('n', 'https://example.invalid', { oauth: { scopes: [], redirectUri: 'https://example.invalid/cb' } }),
    oauthDefinition('n', 'https://example.invalid', { oauth: { scopes: [], redirectUri: 'http://127.0.0.1/cb' } }),
    oauthDefinition('n', 'https://example.invalid', { oauth: { clientId: 'c', clientSecret: 'literal', scopes: [], redirectUri: REDIRECT } }),
    oauthDefinition('n', 'https://example.invalid', { oauth: { clientSecret: '${S}', scopes: [], redirectUri: REDIRECT } }),
    oauthDefinition('n', 'https://example.invalid', {
      oauth: {
        clientId: 'c',
        scopes: [],
        redirectUri: REDIRECT,
        authorizationEndpoint: 'http://example.invalid/a',
        tokenEndpoint: 'https://example.invalid/t',
      },
    }),
    oauthDefinition('n', 'https://example.invalid', {
      oauth: { clientId: 'c', scopes: [], redirectUri: REDIRECT, authorizationEndpoint: 'https://example.invalid/a' },
    }),
    oauthDefinition('n', 'https://example.invalid', { oauth: { clientId: 'c', scopes: [], redirectUri: REDIRECT, authorizationParams: { state: 'x' } } }),
  ]
  for (const definition of bad) assert.throws(() => parse(definition, 'n'), { code: -32602 }, JSON.stringify(definition))
})

test('认证类 http 在宿主里写成带身份文件的 mcp-run，auth none 仍直连', () => {
  const definition = oauthDefinition('gmail', 'https://example.invalid')
  assert.equal(hostTransport(definition), 'stdio')
  assert.equal(hostTransport({ transport: 'http', auth: 'none' }), 'http')
  const entry = launchEntry(definition, join(tmpRoot(), 'mcps'), MESH_BIN, '/home/u/.agent-mesh/claude-host.json')
  assert.equal(entry.transport, 'stdio')
  assert.deepEqual(entry.args.slice(1, 3), ['mcp-run', 'gmail'])
  assert.equal(entry.args.at(-1), '/home/u/.agent-mesh/claude-host.json')
  assert.equal(launchEntry(definition, join(tmpRoot(), 'mcps'), MESH_BIN).args.at(-1), HOST_FILE_PLACEHOLDER)
  assert.deepEqual(launchEntry({ name: 'h', transport: 'http', auth: 'none', url: 'https://example.invalid/mcp' }, '/x', MESH_BIN), {
    transport: 'http',
    url: 'https://example.invalid/mcp',
  })
})

test('OAuth 粘贴回填登录、按范围转发、401 刷新重试、刷新失败和注销', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const { library, root, store, nodeDir } = fixture(t)
  const name = 'gmail'
  await publish(library, root, oauthDefinition(name, origin), 'CLIENT_SECRET=synthetic-client-secret\n')
  // .env 只留主库，不进节点副本，也不随读取外露。
  assert.equal(existsSync(join(nodeDir, name, '.env')), false)
  assert.equal((await library.read(name)).authStatus, 'login-required')
  assert.equal((await library.list()).items.find((item) => item.name === name).authStatus, 'login-required')
  await assert.rejects(library.relay({ name, message: { jsonrpc: '2.0', id: 1, method: 'ping' } }, 'claude'), { code: -32004 })

  const begun = await library.login({ name }, { nodeId: 'mesh-test' })
  const authorization = new URL(begun.authorizationUrl)
  assert.equal(authorization.searchParams.get('client_id'), 'synthetic-client')
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(authorization.searchParams.get('access_type'), 'offline')
  assert.equal(authorization.searchParams.get('scope'), 'read')
  assert.doesNotMatch(begun.authorizationUrl, /synthetic-client-secret/)
  const pendingPath = join(root, 'credentials', 'mcp', `${name}.pending.json`)
  assert.equal(statSync(pendingPath).mode & 0o777, 0o600)
  assert.equal(statSync(join(root, 'credentials', 'mcp')).mode & 0o777, 0o700)

  // state 不符：拒绝，且待完成记录作废（只能用一次）。
  await assert.rejects(library.login({ name, complete: approve(state, begun.authorizationUrl, { state: 'forged' }) }, {}), { code: -32004 })
  assert.equal(existsSync(pendingPath), true)
  await assert.rejects(library.login({ name, complete: 'http://127.0.0.1:1/elsewhere?code=x&state=y' }, {}), { code: -32602 })

  const completed = await library.login({ name, complete: approve(state, begun.authorizationUrl) }, { nodeId: 'mesh-test' })
  assert.equal(completed.status, 'connected')
  assert.equal(existsSync(pendingPath), false)
  const tokenPath = join(root, 'credentials', 'mcp', `${name}.json`)
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600)
  await assert.rejects(library.login({ name, complete: approve(state, begun.authorizationUrl) }, {}), { code: -32004 })
  // 登录后主节点经同一条转发路径补拉工具清单。
  const probed = await until(async () => {
    const d = await library.read(name)
    return d.tools?.length && d
  })
  assert.equal(probed.authStatus, 'connected')
  assert.deepEqual(
    probed.tools.map((tool) => tool.name),
    ['search'],
  )

  const init = await library.relay({ name, message: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } }, 'claude')
  assert.equal(init.session, 'synthetic-session')
  assert.equal(init.messages[0].result.protocolVersion, '2025-06-18')
  const listed = await library.relay(
    { name, session: init.session, protocolVersion: '2025-06-18', message: { jsonrpc: '2.0', id: 2, method: 'tools/list' } },
    'claude',
  )
  assert.equal(listed.messages.length, 2)
  assert.equal(listed.messages[1].result.tools[0].name, 'search')
  assert.equal(state.seen.at(-1).session, 'synthetic-session')
  assert.equal(state.seen.at(-1).version, '2025-06-18')
  assert.deepEqual((await library.relay({ name, message: { jsonrpc: '2.0', method: 'notifications/initialized' } }, 'claude')).messages, [])
  // 范围外的 Agent、非认证 MCP、缺宿主身份都拒绝。
  await assert.rejects(library.relay({ name, message: { jsonrpc: '2.0', id: 3, method: 'ping' } }, 'codex'), { code: -32004 })
  await assert.rejects(library.relay({ name, message: { jsonrpc: '2.0', id: 3, method: 'ping' } }, undefined), { code: -32004 })
  await assert.rejects(library.relay({ name, session: 'bad session', message: { jsonrpc: '2.0', id: 3, method: 'ping' } }, 'claude'), { code: -32602 })

  // 上游作废令牌：401 后刷新一次再重试。
  state.valid.clear()
  const retried = await library.relay({ name, message: { jsonrpc: '2.0', id: 4, method: 'ping' } }, 'claude')
  assert.equal(retried.messages[0].result.echo, 'ping')
  const rows = library.calls({ name, method: 'all' }).items
  assert.equal(rows.length, 5)
  assert.deepEqual(
    rows.map((row) => row.reason ?? row.outcome),
    ['ok', 'not-available', 'ok', 'ok', 'login-required'],
  )
  assert.equal(rows[0].retried, true)
  assert.equal(rows[0].httpStatus, 200)
  assert.ok(!('retried' in rows.at(-1)))
  assert.deepEqual(
    rows.slice(2, 4).map((row) => row.method),
    ['tools/list', 'initialize'],
  )
  assert.equal(state.tokenForms.at(-1).grant_type, 'refresh_token')
  assert.equal(state.tokenForms.at(-1).client_secret, 'synthetic-client-secret')
  const saved = JSON.parse(readFileSync(tokenPath, 'utf8'))
  assert.equal(saved.refreshToken, 'synthetic-refresh')
  assert.equal(saved.accessToken, 'synthetic-access-2')

  // 刷新失败：主动续期一次仍失败，标记 refresh-failed 并审计一次。
  state.valid.clear()
  state.refreshFails = true
  await assert.rejects(library.relay({ name, message: { jsonrpc: '2.0', id: 5, method: 'ping' } }, 'claude'), { code: -32004 })
  assert.equal((await library.read(name)).authStatus, 'refresh-failed')

  const out = await library.logout({ name }, { nodeId: 'mesh-test' })
  assert.deepEqual(out, { name, removed: true, revoked: true })
  assert.deepEqual(state.revoked, ['synthetic-refresh'])
  assert.equal(existsSync(tokenPath), false)
  assert.equal((await library.read(name)).authStatus, 'login-required')

  const audits = store.audits('mcp_audit')
  assert.deepEqual(
    audits.map((a) => a.op).filter((op) => ['login', 'logout', 'refresh-failed'].includes(op)),
    ['login', 'refresh-failed', 'logout'],
  )
  assert.doesNotMatch(JSON.stringify(audits), /synthetic-(?:access|refresh|client-secret|code)/)
  assert.doesNotMatch(JSON.stringify(await library.list()), /synthetic-(?:access|refresh|client-secret)/)
})

test('auth env 从主库 .env 展开请求头，节点副本不带 .env', { timeout: 10000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const { library, root, nodeDir } = fixture(t)
  const name = 'static'
  await publish(
    library,
    root,
    { name, transport: 'http', auth: 'env', url: `${origin}/static`, headers: { 'X-Api-Key': '${API_KEY}' } },
    'API_KEY=synthetic-static-key\n',
  )
  assert.equal(existsSync(join(nodeDir, name, '.env')), false)
  const detail = await until(async () => {
    const d = await library.read(name)
    return d.tools?.length && d
  })
  assert.equal(detail.auth, 'env')
  assert.equal(detail.authStatus, undefined)
  const result = await library.relay({ name, message: { jsonrpc: '2.0', id: 1, method: 'ping' } }, 'claude')
  assert.equal(result.messages[0].result.echo, 'ping')
  assert.equal(state.seen.at(-1).key, 'synthetic-static-key')
  await assert.rejects(library.login({ name }, {}), { code: -32004 })
})

test('从节点经 /mesh 转发，主节点按配对来源节点复核范围', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const primary = await node(t, { config: { nodeId: 'primary', alias: 'main', mcp: { nodeDir: join(tmpRoot(), 'mcps') } } })
  const follower = await node(t, {
    config: {
      nodeId: 'follower',
      alias: 'other',
      topology: { primary: 'main' },
      peers: { primary: { alias: 'main', baseUrl: primary.http.url, secretEnv: 'TEST_TOKEN' } },
      mcp: { nodeDir: join(tmpRoot(), 'mcps') },
    },
  })
  link(follower, 'main', primary)
  link(primary, 'other', follower)
  const name = 'static'
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const dir = join(tmpRoot(), 'pkg')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'mcp.json'),
    JSON.stringify({ name, transport: 'http', auth: 'env', url: `${origin}/static`, headers: { 'X-Api-Key': '${API_KEY}' } }),
  )
  writeFileSync(join(dir, '.env'), 'API_KEY=synthetic-static-key\n', { mode: 0o600 })
  await primary.host.command(operator, 'mcp.update', { name, sourcePath: dir, meshIds: ['other'], agentIds: ['other/claude'] })
  await until(async () => (await primary.ctx.meshMcps.read(name)).tools?.length)
  const before = state.seen.length
  const message = { jsonrpc: '2.0', id: 1, method: 'ping' }
  const relayed = await follower.ctx.meshMcps.relay({ name, message }, 'claude')
  assert.equal(relayed.messages[0].result.echo, 'ping')
  assert.equal(state.seen.length, before + 1)
  const args = { mesh: 'local', section: 'mcpCalls', name, method: 'all' }
  const read = async (mesh) => (await mesh.host.command(operator, 'console.query', args)).meshes[0]
  const local = await read(primary)
  assert.equal(local.ok, true)
  assert.equal(local.result.total, 1)
  const [row] = local.result.items
  assert.equal(row.via, 'peer')
  assert.equal(row.caller.node, follower.config.nodeId)
  assert.equal(row.caller.agent, 'claude')
  assert.equal(existsSync(join(follower.config.stateDir, 'mcp-calls')), false)
  assert.deepEqual((await read(follower)).result, local.result)
  await assert.rejects(follower.host.command({ id: 'host', agentId: 'claude' }, 'console.query', args), { code: -32004 })
  await assert.rejects(follower.ctx.meshMcps.relay({ name, message }, 'codex'), /not available to this Agent/)
  // 主节点本机的同名 Agent 不在范围内。
  await assert.rejects(primary.ctx.meshMcps.relay({ name, message }, 'claude'), /not available to this Agent/)
  // 登录只给 operator：从节点把开始和回填转给主节点，--accept 和注销仍只在主节点。
  await assert.rejects(follower.ctx.meshMcps.login({ name }, {}), /Only auth oauth/)
  await assert.rejects(follower.ctx.meshMcps.login({ name, accept: true }, {}), /primary node/)
  await assert.rejects(follower.ctx.meshMcps.logout({ name }, {}), /primary node/)
  await assert.rejects(primary.host.command({ id: 'host', agentId: 'claude' }, 'mcp.login', { name }), { code: -32004 })
  // operator 作用域没有宿主身份，不能发起转发。
  await assert.rejects(follower.host.command(operator, 'mcp.relay', { name, message }), /host identity/)
  assert.equal(state.seen.length, before + 1)
  const offline = t.mock.method(follower.host.peer, 'rpc', async () => {
    throw Error('synthetic offline')
  })
  assert.equal((await read(follower)).ok, false)
  await assert.rejects(follower.ctx.meshMcps.relay({ name, message }, 'claude'), /offline/)
  assert.equal((await read(primary)).result.total, 3)
  assert.equal(existsSync(join(follower.config.stateDir, 'mcp-calls')), false)
  offline.mock.restore()
})

test('从节点（控制台所在节点）经主节点完成 OAuth 登录，令牌只落在主节点', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const primary = await node(t, { config: { nodeId: 'primary', alias: 'main', mcp: { nodeDir: join(tmpRoot(), 'mcps') } } })
  const follower = await node(t, {
    config: {
      nodeId: 'follower',
      alias: 'other',
      topology: { primary: 'main' },
      peers: { primary: { alias: 'main', baseUrl: primary.http.url, secretEnv: 'TEST_TOKEN' } },
      mcp: { nodeDir: join(tmpRoot(), 'mcps') },
    },
  })
  link(follower, 'main', primary)
  link(primary, 'other', follower)
  const name = 'mail'
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const dir = join(tmpRoot(), 'pkg-mail')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify(oauthDefinition(name, origin)))
  writeFileSync(join(dir, '.env'), 'CLIENT_SECRET=synthetic-client-secret\n', { mode: 0o600 })
  await primary.host.command(operator, 'mcp.update', { name, sourcePath: dir, meshIds: ['other'], agentIds: ['other/claude'] })

  // 宿主身份不能经从节点发起登录。
  await assert.rejects(follower.host.command({ id: 'host', agentId: 'claude' }, 'mcp.login', { name }), { code: -32004 })
  const begun = await follower.host.command(operator, 'mcp.login', { name })
  assert.equal(begun.name, name)
  assert.match(begun.authorizationUrl, /code_challenge_method=S256/)
  assert.equal(begun.redirectUri, REDIRECT)
  const done = await follower.host.command(operator, 'mcp.login', { name, complete: approve(state, begun.authorizationUrl) })
  assert.equal(done.status, 'connected')
  assert.equal(JSON.stringify(done).includes('synthetic-access'), false)
  assert.equal(existsSync(primary.ctx.meshMcps.credentials.tokenPath(name)), true)
  assert.equal(existsSync(follower.ctx.meshMcps.credentials.tokenPath(name)), false)
  assert.equal((await follower.ctx.meshMcps.read(name)).authStatus, 'connected')
  // 回填只能用一次。
  await assert.rejects(follower.host.command(operator, 'mcp.login', { name, complete: approve(state, begun.authorizationUrl) }), /No pending login/)
})

test('mcp-run 转发模式：initialize 前排队，失败按请求回 JSON-RPC 错误', async () => {
  const calls = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const call = async (args) => {
    calls.push(args)
    if (args.message.method === 'initialize') {
      await gate
      return { messages: [{ jsonrpc: '2.0', id: args.message.id, result: { protocolVersion: '2025-06-18' } }], session: 's-1' }
    }
    if (args.message.method === 'boom') throw new Error('upstream failed')
    return { messages: args.message.id === undefined ? [] : [{ jsonrpc: '2.0', id: args.message.id, result: {} }] }
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = []
  output.on('data', (chunk) =>
    lines.push(
      ...chunk
        .toString()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    ),
  )
  const done = runMcpRelay('gmail', call, { input, output })
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n{not json}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'boom' })}\n`)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  release()
  input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })}`)
  assert.equal(await done, 0)
  assert.ok(calls.slice(1).every((c) => c.session === 's-1' && c.protocolVersion === '2025-06-18' && c.name === 'gmail'))
  assert.deepEqual(lines.find((l) => l.id === 2).error, { code: -32603, message: 'upstream failed' })
  assert.equal(lines.find((l) => l.id === null).error.code, -32700)
  assert.ok(lines.find((l) => l.id === 3).result)
})

test('SSE 解析与 mcp-lib login/logout 解析', () => {
  assert.deepEqual(sseMessages('event: message\ndata: {"id":1}\n\n: comment\ndata: {"a":\ndata: 2}\n\n'), [{ id: 1 }, { a: 2 }])
  assert.deepEqual(parseLibraryCommand('mcp-lib', 'login', 'gmail', {}), { method: 'mcp.login', args: { name: 'gmail' } })
  assert.deepEqual(parseLibraryCommand('mcp-lib', 'login', 'gmail', { complete: 'http://127.0.0.1:1/cb?code=c' }), {
    method: 'mcp.login',
    args: { name: 'gmail', complete: 'http://127.0.0.1:1/cb?code=c' },
  })
  assert.deepEqual(parseLibraryCommand('mcp-lib', 'login', 'gmail', { accept: true }), { method: 'mcp.login', args: { name: 'gmail', accept: true } })
  assert.deepEqual(parseLibraryCommand('mcp-lib', 'logout', 'gmail', {}), { method: 'mcp.logout', args: { name: 'gmail' } })
  assert.throws(() => parseLibraryCommand('mcp-lib', 'login', undefined, {}), /requires a NAME/)
})

test('分发：认证类 MCP 写入带身份文件的转发条目（含直连 Mesh 的 DSH），缺身份文件的宿主标为不支持', async (t) => {
  const memory = () => {
    const rows = new Map()
    return {
      rows,
      transports: ['stdio', 'http'],
      list: async () => new Map(rows),
      apply: async (name, entry) => {
        rows.set(name, entry)
      },
      remove: async (name) => {
        rows.delete(name)
      },
    }
  }
  const root = tmpRoot()
  const store = new Store(':memory:')
  const config = { nodeId: 'mesh-test', alias: 'local', stateDir: root, mcp: { nodeDir: join(root, 'node-mcps'), targets: ['claude', 'dsh'] } }
  // 内置桥只给 claude；转发条目另取身份文件，直连 Mesh 的 dsh 也有，codex 没有。
  const targets = { claude: memory(), dsh: memory(), codex: memory() }
  config.mcp.targets.push('codex')
  const hostFiles = { claude: join(root, 'claude-host.json'), dsh: join(root, 'dsh-host.json') }
  const library = new McpLibrary(
    config,
    store,
    null,
    MESH_BIN,
    (id) => targets[id],
    undefined,
    '5.8.0',
    (id) => (id === 'claude' ? hostFiles[id] : undefined),
    undefined,
    outbound,
    (id) => hostFiles[id],
  )
  t.after(async () => {
    await library.close()
    store.close()
  })
  await publish(library, root, oauthDefinition('gmail', 'https://example.invalid'), 'CLIENT_SECRET=synthetic-client-secret\n', {
    meshIds: ['local'],
    agentIds: ['local/claude', 'local/dsh', 'local/codex'],
  })
  const entry = targets.claude.rows.get('gmail')
  assert.equal(entry.transport, 'stdio')
  assert.deepEqual(entry.args.slice(1, 3), ['mcp-run', 'gmail'])
  assert.deepEqual(entry.args.slice(-2), ['--host-file', hostFiles.claude])
  assert.doesNotMatch(JSON.stringify(entry), /synthetic-client-secret|example\.invalid/)
  assert.deepEqual(targets.dsh.rows.get('gmail').args.slice(-2), ['--host-file', hostFiles.dsh])
  assert.equal(targets.dsh.rows.has('agent_mesh'), false)
  assert.equal(targets.codex.rows.has('gmail'), false)
  const result = await library.distributeAll()
  assert.ok(
    result.skipped.some((row) => row.target === 'local/codex' && row.status === 'unsupported'),
    JSON.stringify(result.skipped),
  )
})

test('定义改动只通知不停用：记一次审计、列表带 authChanged，operator 确认后消失', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const { library, root, store } = fixture(t)
  const name = 'gmail'
  const original = oauthDefinition(name, origin)
  await publish(library, root, original, 'CLIENT_SECRET=synthetic-client-secret\n')
  const begun = await library.login({ name }, {})
  await library.login({ name, complete: approve(state, begun.authorizationUrl) }, {})
  await until(async () => (await library.read(name)).tools?.length)
  const message = { jsonrpc: '2.0', id: 1, method: 'ping' }
  assert.equal((await library.read(name)).authChanged, undefined)

  // 放宽范围标签：令牌照常可用，状态仍是 connected，带改动提示。
  await library.update({ name, text: JSON.stringify(original), meshIds: ['local'], agentIds: ['local/claude', 'local/codex'] })
  assert.equal((await library.relay({ name, message }, 'codex')).messages[0].result.echo, 'ping')
  await library.relay({ name, message }, 'claude')
  const detail = await library.read(name)
  assert.equal(detail.authStatus, 'connected')
  assert.deepEqual(detail.authChanged, ['scope-tags'])
  assert.deepEqual((await library.list()).items.find((item) => item.name === name).authChanged, ['scope-tags'])
  const changedAudits = () => store.audits('mcp_audit').filter((a) => a.op === 'definition-changed')
  assert.equal(changedAudits().length, 1)

  // 再改地址：新的改动再通知一次。
  const other = await fakeServer(t)
  await library.update({
    name,
    text: JSON.stringify({ ...original, url: `${other.origin}/mcp` }),
    meshIds: ['local'],
    agentIds: ['local/claude', 'local/codex'],
  })
  await library.relay({ name, message }, 'claude').catch(() => {})
  assert.deepEqual((await library.read(name)).authChanged, ['address', 'scope-tags'])
  assert.equal(changedAudits().length, 2)
  assert.doesNotMatch(JSON.stringify(store.audits('mcp_audit')), /synthetic-(?:access|refresh|client-secret)/)

  // 回滚到登录时的版本：提示消失。
  await library.rollback({ name, version: '1.0.0' })
  assert.equal((await library.read(name)).authChanged, undefined)

  // operator 确认当前定义，不用重新授权。
  await library.update({ name, text: JSON.stringify(original), meshIds: ['local'], agentIds: ['local/claude', 'local/dsh'] })
  const accepted = await library.login({ name, accept: true }, { nodeId: 'mesh-test' })
  assert.deepEqual(accepted, { name, status: 'connected', accepted: ['scope-tags'] })
  assert.equal((await library.read(name)).authChanged, undefined)
  assert.equal(store.audits('mcp_audit').filter((a) => a.op === 'definition-accepted').length, 1)
  await assert.rejects(library.login({ name, accept: true, complete: 'http://127.0.0.1:1/cb' }, {}), { code: -32602 })
})

test('使用时主动续期：续期失败先再续期一次重试，仍失败才通知用户一次，恢复后复位', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const notices = []
  const io = {
    ...outbound,
    notifyUser: async (notice) => {
      notices.push(notice)
      return 'test-channel'
    },
  }
  const { library, root, store } = fixture(t, {}, io)
  const name = 'gmail'
  await publish(library, root, oauthDefinition(name, origin), 'CLIENT_SECRET=synthetic-client-secret\n')
  const call = (id) => library.relay({ name, message: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search' } } }, 'claude')
  // 未登录：不重试也不通知。
  await assert.rejects(call(1), { code: -32004 })
  assert.equal(notices.length, 0)

  const begun = await library.login({ name }, {})
  await library.login({ name, complete: approve(state, begun.authorizationUrl) }, {})
  await until(async () => (await library.read(name)).tools?.length)
  const tokenPath = join(root, 'credentials', 'mcp', `${name}.json`)
  const token = () => JSON.parse(readFileSync(tokenPath, 'utf8'))
  const refreshes = () => state.tokenForms.filter((form) => form.grant_type === 'refresh_token').length

  // 令牌到期、第一次续期失败：再主动续期一次成功，调用照常返回，不通知。
  writeFileSync(tokenPath, JSON.stringify({ ...token(), expiresAt: Date.now() - 1000 }), { mode: 0o600 })
  state.refreshFailNext = 1
  let before = refreshes()
  assert.equal((await call(2)).messages[0].result.echo, 'tools/call')
  assert.equal(refreshes() - before, 2)
  assert.equal(token().refreshFailedAt, undefined)
  assert.equal((await library.read(name)).authStatus, 'connected')
  assert.equal(notices.length, 0)

  // 上次续期失败过的令牌即使没到期也先续期，成功后状态回到 connected。
  writeFileSync(tokenPath, JSON.stringify({ ...token(), refreshFailedAt: Date.now() }), { mode: 0o600 })
  assert.equal((await library.read(name)).authStatus, 'refresh-failed')
  before = refreshes()
  assert.equal((await call(3)).messages[0].result.echo, 'tools/call')
  assert.equal(refreshes() - before, 1)
  assert.equal((await library.read(name)).authStatus, 'connected')

  // 上游 401 且续期一直失败：主动续期一次仍失败才通知，同一次失效只通知一次。
  state.valid.clear()
  state.refreshFails = true
  await assert.rejects(call(4), { code: -32004 })
  await assert.rejects(call(5), { code: -32004 })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].urgency, 'urgent')
  assert.equal(notices[0].source, 'Agent Mesh')
  assert.match(notices[0].title, /gmail/)
  assert.match(notices[0].text, /mcp-lib login gmail/)
  assert.equal(typeof token().userNotifiedAt, 'number')
  assert.doesNotMatch(JSON.stringify(notices), /synthetic-(?:access|refresh|client-secret|code)/)

  const attempts = library.calls({ name, method: 'all' }).items
  assert.equal(attempts.length, 5)
  assert.ok(attempts.slice(0, 2).every((r) => r.retried && r.reason === 'unauthorized'))
  assert.equal(attempts[3].retried, true)
  // 恢复后复位：再次失效会重新通知。
  state.refreshFails = false
  assert.equal((await call(6)).messages[0].result.echo, 'tools/call')
  assert.equal(token().userNotifiedAt, undefined)
  state.valid.clear()
  state.refreshFails = true
  await assert.rejects(call(7), { code: -32004 })
  assert.equal(notices.length, 2)

  const ops = store.audits('mcp_audit').map((a) => a.op)
  assert.equal(ops.filter((op) => op === 'user-notified').length, 2)
  const notified = store.audits('mcp_audit').find((a) => a.op === 'user-notified')
  assert.match(JSON.stringify(notified), /test-channel/)
  assert.doesNotMatch(JSON.stringify(store.audits('mcp_audit')), /synthetic-(?:access|refresh|client-secret|code)/)
})

test('通知没写成只记审计，原错误照常返回调用方；下次失败再通知', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  let down = true
  const notices = []
  const io = {
    ...outbound,
    notifyUser: async (notice) => {
      if (down) throw new Error('channel down')
      notices.push(notice)
      return 'test-channel'
    },
  }
  const { library, root, store } = fixture(t, {}, io)
  const name = 'gmail'
  await publish(library, root, oauthDefinition(name, origin), 'CLIENT_SECRET=synthetic-client-secret\n')
  const begun = await library.login({ name }, {})
  await library.login({ name, complete: approve(state, begun.authorizationUrl) }, {})
  state.valid.clear()
  state.refreshFails = true
  const call = () =>
    assert.rejects(library.relay({ name, message: { jsonrpc: '2.0', id: 1, method: 'ping' } }, 'claude'), { code: -32004, message: /invalid_grant/ })
  await call()
  assert.ok(store.audits('mcp_audit').some((a) => a.op === 'user-notify-failed'))
  down = false
  await call()
  await call()
  assert.equal(notices.length, 1)
})

test('OAuth 续期后仍 401，保留原错误且只写一次调用', async (t) => {
  const { origin, state } = await fakeServer(t)
  const { library, root } = fixture(t)
  const name = 'demo'
  await publish(library, root, oauthDefinition(name, origin), 'CLIENT_SECRET=synthetic-client-secret\n')
  const begun = await library.login({ name }, {})
  await library.login({ name, complete: approve(state, begun.authorizationUrl) }, {})
  await until(async () => (await library.read(name)).tools?.length)
  state.rejectAll = true
  await assert.rejects(library.relay({ name, message: { id: 1, method: 'ping' } }, 'claude'), /HTTP 401/)
  const { items } = library.calls({ name, method: 'all' })
  assert.equal(items.length, 1)
  assert.deepEqual([items[0].reason, items[0].httpStatus, items[0].retried], ['unauthorized', 401, true])
})

test('主节点调用日志、观察权限、批量乱序匹配与敏感内容隔离', { timeout: 20000 }, async (t) => {
  const { origin, state } = await fakeServer(t)
  const mesh = await node(t, { config: { skills: { targets: { one: tmpRoot(), two: tmpRoot() } }, mcp: { nodeDir: join(tmpRoot(), 'mcps') } } })
  const library = mesh.ctx.meshMcps
  const name = 'static'
  const scope = { meshIds: ['test'], agentIds: ['test/one'] }
  await publish(
    library,
    tmpRoot(),
    {
      name,
      transport: 'http',
      auth: 'env',
      url: origin + '/static',
      headers: { 'X-Api-Key': '${API_KEY}' },
    },
    'API_KEY=synthetic-static-key\n',
    scope,
  )
  await until(async () => (await library.read(name)).tools?.length)
  const args = { mesh: 'local', section: 'mcpCalls', name }
  const inspect = async (extra = {}) => (await mesh.host.command(operator, 'console.query', { ...args, ...extra })).meshes[0]
  await assert.rejects(mesh.host.command({ id: 'host', agentId: 'one' }, 'console.query', args), { code: -32004 })
  await assert.rejects(mesh.host.command(operator, 'console.query', { ...args, mesh: 'all' }), { code: -32602 })
  await library.update({ name: 'direct', text: JSON.stringify({ name: 'direct', transport: 'http', url: origin + '/direct' }) })
  for (const extra of [
    { name: undefined },
    { name: 'missing' },
    { name: 'direct' },
    { method: 'ping' },
    { days: 2 },
    { outcome: 'ok' },
    { agent: 'one' },
    { tool: 'bad tool' },
    { offset: -1 },
    { limit: 201 },
  ]) {
    assert.equal((await inspect(extra)).ok, false)
  }
  const message = (id, tool) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: { query: 'CANARY_ARG_合成' } } })
  const relay = (message, signal) => library.relay({ name, message, session: 'CANARY_SESSION' }, 'one', signal)
  const result = { content: [{ type: 'text', text: 'CANARY_RESULT_合成' }] }
  const error = { code: -12345, message: 'CANARY_MESSAGE', data: 'CANARY_DATA' }
  state.handle = (request, res) => {
    if (Array.isArray(request)) {
      res.end(
        JSON.stringify([
          { id: request[1].id, error },
          { id: request[0].id, result },
        ]),
      )
    } else if (request.params?.name === 'unavailable') {
      res.writeHead(503, 'CANARY_STATUS')
      res.end('CANARY_HTTP')
    } else if (request.params?.name === 'large') res.end('x'.repeat(2 * 1024 * 1024 + 1))
    else if (request.params?.name === 'bad') res.end('CANARY_BAD_JSON')
    else if (request.params?.name === 'wait') return true
    else res.end(JSON.stringify({ id: request.id, result: { isError: true, content: 'CANARY_TOOL' } }))
    return true
  }
  const batch = [message('CANARY_ID', 'search'), message(0, 'rpc'), { jsonrpc: '2.0', method: 'notifications/initialized' }]
  const response = await relay(batch)
  assert.deepEqual(response.messages[0].error, error)
  assert.equal((await inspect()).result.total, 2)
  await relay(message(3, 'tool'))
  await assert.rejects(relay(message(4, 'unavailable')), /HTTP 503 CANARY_STATUS: CANARY_HTTP/)
  await assert.rejects(relay(message(5, 'large')), /exceeds/)
  await assert.rejects(relay(message(6, 'bad')), /CANARY_BAD_JSON/)
  const cancel = new AbortController()
  cancel.abort()
  await assert.rejects(relay(message(7, 'cancel'), cancel.signal))
  mesh.config.mcp.relayTimeoutMs = 50
  await assert.rejects(relay(message(8, 'wait')))
  const page = (await inspect()).result
  assert.equal(page.total, 8)
  assert.deepEqual(page.agents, [mesh.config.nodeId + '/one'])
  const byTool = Object.fromEntries(page.items.map((r) => [r.tool, r]))
  assert.equal(byTool.search.outcome, 'ok')
  assert.equal(byTool.search.via, 'local')
  assert.deepEqual(byTool.search.argKeys, ['query'])
  assert.equal(byTool.search.argsBytes, Buffer.byteLength(JSON.stringify(batch[0].params)))
  assert.equal(byTool.search.resultBytes, Buffer.byteLength(JSON.stringify(result)))
  assert.equal(byTool.search.httpStatus, 200)
  assert.equal(byTool.rpc.outcome, 'rpc-error')
  assert.equal(byTool.rpc.errorCode, error.code)
  assert.equal(byTool.rpc.resultBytes, Buffer.byteLength(JSON.stringify(error)))
  assert.equal(byTool.tool.outcome, 'tool-error')
  assert.equal(byTool.unavailable.httpStatus, 503)
  assert.equal(byTool.unavailable.errorCode, -32004)
  for (const [key, reason] of Object.entries({ unavailable: 'http-error', large: 'too-large', bad: 'bad-response', cancel: 'canceled', wait: 'timeout' })) {
    assert.equal(byTool[key].outcome, 'failed')
    assert.equal(byTool[key].reason, reason)
    assert.ok(!('resultBytes' in byTool[key]))
  }
  const filtered = (await inspect({ agent: page.agents[0], outcome: 'failed-only', limit: 1, offset: 1 })).result
  assert.equal(filtered.total, 7)
  assert.equal(filtered.items.length, 1)
  for (const raw of [JSON.stringify(page), ...library.callLog.files().map((file) => readFileSync(file, 'utf8'))]) {
    for (const marker of ['CANARY_', 'synthetic-static-key', origin, 'mcp-session-id', 'X-Api-Key']) assert.ok(!raw.includes(marker))
  }
})

test('日志路径不可写不影响调用，同一小时只记录一次诊断', async (t) => {
  const { origin } = await fakeServer(t)
  const mesh = await node(t, { config: { mcp: { nodeDir: join(tmpRoot(), 'mcps') } } })
  const library = mesh.ctx.meshMcps
  const name = 'static'
  await publish(
    library,
    tmpRoot(),
    {
      name,
      transport: 'http',
      auth: 'env',
      url: origin + '/static',
      headers: { 'X-Api-Key': '${API_KEY}' },
    },
    'API_KEY=synthetic-static-key\n',
    { meshIds: ['*'], agentIds: ['*'] },
  )
  writeFileSync(library.callLog.dir, 'synthetic obstruction')
  for (const id of [1, 2]) {
    const response = await library.relay({ name, message: { id, method: 'ping' } }, 'one')
    assert.equal(response.messages[0].result.echo, 'ping')
  }
  const count = mesh.store.db
    .prepare("SELECT count(*) n FROM kv WHERE bucket='diagnostics' AND json_extract(value,'$.error')='MCP call log write failed'")
    .get()
  assert.equal(count.n, 1)
})
