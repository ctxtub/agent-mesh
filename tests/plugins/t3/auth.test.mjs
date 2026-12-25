// provenance: synthetic T3 OAuth and MCP server, shaped by the batch 0 protocol and runtime schemas.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, globalAgent } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runtimePlugin } from '@agent-mesh/base'
import { credentialStatus } from '@agent-mesh/infra/credential-status'
import { openDatabase } from '@agent-mesh/store'
import { MeshNode } from '../../../apps/cli/lib/daemon.js'
import { beginLogin, credentialPath, credentialSummary, finishLogin, readCredential, rotationLock } from '../../../packages/adapter/adapter-t3/lib/auth.js'
import { T3Driver } from '../../../packages/adapter/adapter-t3/lib/driver.js'
import { T3McpClient } from '../../../packages/adapter/adapter-t3/lib/mcp-client.js'
import { models, probeQuota } from '../../../packages/adapter/adapter-t3/lib/models.js'
import { verifyPendingRuns } from '../../../packages/adapter/adapter-t3/lib/reconcile.js'
import { modelQuota } from '../../../packages/collab/dispatch/lib/steps.js'
import { cliMain, hostPlugins, link, node as meshNode, rpc, TOKEN, request as taskRequest, until } from '../../helpers.mjs'

const schema = (required, properties) => ({ type: 'object', required, properties })
const string = { type: 'string' }
function tools() {
  return Object.entries({
    orchestrator_capabilities: schema([], {}),
    t3_thread_launch: schema(['title'], {
      title: string,
      projectId: string,
      modelSelection: { type: 'object' },
      workspaceStrategy: { anyOf: [schema(['type'], { type: { const: 'root' } })] },
      runtimeMode: { enum: ['auto', 'full-access'] },
      message: string,
      clientRequestId: string,
    }),
    t3_thread_send: schema(['threadId', 'message'], {
      threadId: string,
      message: string,
      clientRequestId: string,
      mode: { enum: ['auto', 'queue', 'steer'] },
    }),
    t3_thread_wait: schema(['threadId'], { threadId: string, runId: string, timeoutMs: { type: 'number' } }),
    t3_thread_read: schema(['threadId'], {
      threadId: string,
      view: { enum: ['messages', 'activity'] },
      afterPosition: { type: 'integer' },
      beforePosition: { type: 'integer' },
      itemId: string,
      textOffset: { type: 'integer' },
      limit: { type: 'integer' },
      runLimit: { type: 'integer' },
      maxCharsPerItem: { type: 'integer' },
    }),
    t3_thread_interrupt: schema(['threadId'], { threadId: string, runId: string }),
  }).map(([name, inputSchema]) => ({ name, inputSchema }))
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-test-t3-'))
  const stateDir = join(root, 'state')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const oldHome = process.env.HOME
  mkdirSync(workspace)
  mkdirSync(join(home, '.t3', 'userdata'), { recursive: true })
  process.env.HOME = home
  const db = openDatabase(join(home, '.t3', 'userdata', 'statev2.sqlite'))
  db.exec('CREATE TABLE projection_projects(project_id, workspace_root, deleted_at)')
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, NULL)').run('fixture-project', workspace)
  db.close()
  const options = {
    grants: new Set(),
    calls: [],
    modeLimits: [],
    approvedMode: 'full-access',
    revoked: 0,
    issued: 0,
    invalidCode: false,
    drift: undefined,
    missing: undefined,
    registrationMismatch: false,
    tokenOrigin: undefined,
    paused: false,
    protocol: '2025-06-18',
  }
  let registered
  let authUrl
  let origin
  let tunnelOrigin
  let serial = 0
  const handler = async (req, res) => {
    const isTunnel = req.socket.localPort === tunnel.address()?.port
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    const raw = []
    for await (const chunk of req) raw.push(chunk)
    const body = Buffer.concat(raw).toString('utf8')
    if (req.headers.origin) return res.writeHead(403).end()
    if (req.url === '/.well-known/t3/environment')
      return json({ environmentId: isTunnel ? (options.tunnelEnvironmentId ?? 'fixture-environment') : 'fixture-environment' })
    if (isTunnel && req.url === '/.well-known/oauth-authorization-server')
      return json({
        issuer: options.issuer ?? tunnelOrigin,
        authorization_endpoint: (options.authorizeOrigin ?? tunnelOrigin) + '/oauth/mcp/authorize',
        token_endpoint: (options.tokenOrigin ?? tunnelOrigin) + '/oauth/mcp/token',
        registration_endpoint: (options.registerOrigin ?? tunnelOrigin) + '/oauth/mcp/register',
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      })
    if (isTunnel && req.url === '/oauth/mcp/register') {
      registered = JSON.parse(body).redirect_uris[0]
      return json({ client_id: 'fixture-client', token_endpoint_auth_method: 'none', redirect_uris: options.registrationMismatch ? [] : [registered] }, 201)
    }
    if (isTunnel && req.url === '/oauth/mcp/token') {
      const params = new URLSearchParams(body)
      const challenge = createHash('sha256')
        .update(params.get('code_verifier') ?? '')
        .digest('base64url')
      if (
        options.invalidCode ||
        challenge !== authUrl?.searchParams.get('code_challenge') ||
        params.get('client_id') !== 'fixture-client' ||
        params.get('redirect_uri') !== registered ||
        params.get('code') !== 'synthetic-code' ||
        params.get('resource') !== tunnelOrigin + '/mcp'
      ) {
        return json({ error: 'invalid_grant', error_description: 'raw upstream diagnostic' }, 400)
      }
      const token = `synthetic-token-${++options.issued}`
      options.grants.add(token)
      return json({
        token_type: 'Bearer',
        access_token: token,
        expires_in: 30 * 86400,
        scope: options.scopes ?? 'orchestration:read orchestration:operate settings:write source-control:write',
      })
    }
    if (req.url === '/oauth/mcp/revoke') {
      ;(options.revocationAttempts ??= []).push(isTunnel ? 'tunnel' : 'local')
      if (!isTunnel && options.localRevocationStatus) return res.writeHead(options.localRevocationStatus).end()
      if (options.grants.delete(new URLSearchParams(body).get('token'))) options.revoked++
      return res.writeHead(200).end()
    }
    if (isTunnel || req.url !== '/mcp') return res.writeHead(404).end()
    if (!options.grants.has(req.headers.authorization?.slice(7))) return res.writeHead(401).end()
    options.modeLimits.push(req.headers['t3-mode-limit'])
    if (req.method === 'DELETE') return res.writeHead(204).end()
    const frame = JSON.parse(body)
    options.calls.push(frame.method)
    const respond = (result) => json({ jsonrpc: '2.0', id: frame.id, result })
    if (frame.method === 'initialize') {
      await options.beforeInitialize?.()
      if (options.paused) return
      res.setHeader('Mcp-Session-Id', `synthetic-session-${++serial}`)
      if (frame.params.protocolVersion !== '2025-06-18') return res.writeHead(400).end()
      return respond({ protocolVersion: options.protocol, capabilities: { tools: {} } })
    }
    if (!req.headers['mcp-session-id']) return res.writeHead(400).end()
    if (frame.method === 'notifications/initialized') return res.writeHead(202).end()
    if (frame.method === 'tools/list') {
      const rows = tools().filter((row) => row.name !== options.missing)
      if (options.drift) options.drift(rows)
      if (options.singleToolPage) return respond({ tools: rows })
      return frame.params.cursor ? respond({ tools: rows.slice(2) }) : respond({ tools: rows.slice(0, 2), nextCursor: 'second-page' })
    }
    if (frame.method === 'tools/call') {
      const { name, arguments: args } = frame.params
      if (options.beforeTool?.(name, req, res, respond)) return
      if (name !== 'orchestrator_capabilities') {
        if (!options.handle) return res.writeHead(400).end()
        const result = await options.handle(name, args, req.headers.authorization?.slice(7))
        if (result === undefined) return res.writeHead(404).end()
        return respond({ structuredContent: result })
      }
      options.capabilityCalls = (options.capabilityCalls ?? 0) + 1
      const result = {
        runtimeMode: options.approvedMode,
        providers: [{ providerInstanceId: 'fixture-instance', canRunChildTask: true, runtimeModes: ['auto', 'full-access'] }],
        features: { cancellation: true, incrementalThreadRead: true, asyncPolling: true },
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('event: message\r\n')
      res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { structuredContent: result } }) + '\r\n\r\n')
      return
    }
    res.writeHead(400).end()
  }
  const server = createServer(handler)
  const tunnel = createServer(handler)
  const listen = (host) => new Promise((resolve) => host.listen(0, '127.0.0.1', resolve))
  const stop = (host) =>
    new Promise((resolve) => {
      host.close(resolve)
      host.closeAllConnections()
    })
  await Promise.all([listen(server), listen(tunnel)])
  origin = 'http://127.0.0.1:' + server.address().port
  tunnelOrigin = 'http://127.0.0.1:' + tunnel.address().port
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    await Promise.all([stop(server), stop(tunnel)])
    rmSync(root, { recursive: true, force: true })
  })
  const authOptions = () => ({
    stateDir,
    localOrigin: origin,
    allowLoopbackHttp: true,
    signal: new AbortController().signal,
  })
  const begin = async (custom = {}) => {
    authUrl = new URL(await beginLogin({ ...authOptions(), origin: tunnelOrigin, ...custom }))
    const callback = new URL(authUrl.searchParams.get('redirect_uri'))
    callback.search = new URLSearchParams({
      code: 'synthetic-code',
      state: authUrl.searchParams.get('state'),
      iss: tunnelOrigin,
    })
    return callback
  }
  const finish = (callback, custom = {}) =>
    finishLogin({
      ...authOptions(),
      callback: String(callback),
      probe: async (candidate, signal) => {
        const client = new T3McpClient(origin, candidate)
        try {
          return (await client.call('orchestrator_capabilities', {}, signal)).runtimeMode
        } finally {
          await client.close()
        }
      },
      canRetire: async () => true,
      ...custom,
    })
  const authorize = async (custom = {}) => finish(await begin(), custom)
  const pending = join(dirname(credentialPath(stateDir)), 'pending.json')
  return {
    root,
    stateDir,
    home,
    workspace,
    options,
    origin,
    tunnelOrigin,
    begin,
    finish,
    authorize,
    pending,
    get authUrl() {
      return authUrl
    },
    stopHost: () => stop(server),
  }
}

test('authorization and MCP requests bypass the process-wide HTTP agent', async (t) => {
  const { authorize } = await fixture(t)
  const proxy = t.mock.method(globalAgent, 'createConnection', () => {
    throw new Error('unexpected global HTTP agent')
  })
  await authorize()
  assert.equal(proxy.mock.callCount(), 0)
})

test('creates a private one-use PKCE record, replaces it on restart, and publishes the grant after callback', async (t) => {
  const f = await fixture(t)
  const first = await f.begin()
  const callback = await f.begin()
  assert.equal(statSync(f.pending).mode & 0o777, 0o600)
  assert.equal(readCredential(f.stateDir), undefined)
  const pending = JSON.parse(readFileSync(f.pending, 'utf8'))
  assert.deepEqual(Object.keys(pending).sort(), ['clientId', 'createdAt', 'origin', 'redirectUri', 'resource', 'state', 'verifier'])
  assert.equal(pending.origin, f.tunnelOrigin)
  assert.equal(pending.resource, f.tunnelOrigin + '/mcp')
  assert.equal(f.authUrl.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(f.authUrl.searchParams.get('code_challenge') === createHash('sha256').update(pending.verifier).digest('base64url'), true)
  assert.equal(first.searchParams.get('state') === callback.searchParams.get('state'), false)

  const result = await f.finish(callback)
  assert.equal(existsSync(f.pending), false)
  assert.equal(result.authOrigin, f.tunnelOrigin)
  assert.equal(result.daysRemaining, 30)
  assert.equal(readCredential(f.stateDir).authOrigin, f.tunnelOrigin)
  await assert.rejects(f.finish(callback), /pending authorization is missing/)
  assert.equal(f.options.issued, 1)
})

test('accepts the local T3 service as a plain-HTTP issuer without the test override', async (t) => {
  const f = await fixture(t)
  // The fixture serves OAuth metadata from its second listener, so that listener plays the local T3 here.
  const local = { localOrigin: f.tunnelOrigin, allowLoopbackHttp: false }
  await assert.rejects(f.begin({ localOrigin: f.origin, allowLoopbackHttp: false }), /must be an HTTPS origin/)
  const callback = await f.begin(local)
  assert.equal(f.authUrl.origin, f.tunnelOrigin)
  await f.finish(callback, local)
  assert.equal(readCredential(f.stateDir).authOrigin, f.tunnelOrigin)
})

test('rejects a different environment, mismatched issuer, cross-origin endpoints and unconfirmed registration', async (t) => {
  const f = await fixture(t)
  for (const [key, value, error] of [
    ['tunnelEnvironmentId', 'different-environment', /environmentId does not match/],
    ['issuer', f.origin, /issuer or PKCE metadata/],
    ['authorizeOrigin', f.origin, /same authorization origin/],
    ['registerOrigin', f.origin, /same authorization origin/],
    ['tokenOrigin', f.origin, /same authorization origin/],
    ['registrationMismatch', true, /did not confirm the callback URI/],
  ]) {
    f.options[key] = value
    await assert.rejects(f.begin(), error)
    assert.equal(existsSync(f.pending), false)
    f.options[key] = undefined
  }

  const callback = await f.begin()
  f.options.tunnelEnvironmentId = 'changed-after-registration'
  await assert.rejects(f.finish(callback), /environmentId does not match/)
  assert.equal(existsSync(f.pending), false)
  assert.equal(f.options.issued, 0)
})

test('rejects malformed or mismatched callbacks and consumes pending authorization on each failure', async (t) => {
  const f = await fixture(t)
  for (const [mutate, error] of [
    [
      (url) => {
        url.searchParams.set('state', 'different')
      },
      /state mismatch/,
    ],
    [
      (url) => {
        url.searchParams.append('state', url.searchParams.get('state'))
      },
      /state mismatch/,
    ],
    [
      (url) => {
        url.searchParams.set('iss', f.origin)
      },
      /issuer mismatch/,
    ],
    [
      (url) => {
        url.searchParams.append('iss', f.tunnelOrigin)
      },
      /issuer mismatch/,
    ],
    [
      (url) => {
        url.hostname = 'localhost'
      },
      /URI mismatch/,
    ],
    [
      (url) => {
        url.pathname += '/wrong'
      },
      /URI mismatch/,
    ],
    [
      (url) => {
        url.hash = 'fragment'
      },
      /URI mismatch/,
    ],
    [
      (url) => {
        url.searchParams.set('error', 'denied')
      },
      /was denied/,
    ],
    [
      (url) => {
        url.searchParams.delete('code')
      },
      /code is missing/,
    ],
    [
      (url) => {
        url.searchParams.append('code', 'another-code')
      },
      /or repeated/,
    ],
  ]) {
    const callback = await f.begin()
    mutate(callback)
    await assert.rejects(f.finish(callback), error)
    assert.equal(existsSync(f.pending), false)
  }
  await f.begin()
  await assert.rejects(f.finish('invalid-url'), /URI mismatch/)
  assert.equal(existsSync(f.pending), false)
  assert.equal(f.options.issued, 0)
  assert.equal(readCredential(f.stateDir), undefined)
})

test('rejects expired, too-open and symlinked pending records without opening the callback target', async (t) => {
  const f = await fixture(t)
  let callback = await f.begin()
  const pending = JSON.parse(readFileSync(f.pending, 'utf8'))
  writeFileSync(f.pending, JSON.stringify({ ...pending, createdAt: Date.now() - 600_001 }))
  await assert.rejects(f.finish(callback), /pending authorization expired/)
  assert.equal(existsSync(f.pending), false)

  callback = await f.begin()
  chmodSync(f.pending, 0o644)
  await assert.rejects(f.begin(), /pending authorization file is invalid or has unsafe permissions/)
  await assert.rejects(f.finish(callback), /pending authorization file is invalid or has unsafe permissions/)
  assert.equal(existsSync(f.pending), false)

  callback = await f.begin()
  const stored = join(f.root, 'pending-target')
  renameSync(f.pending, stored)
  symlinkSync(stored, f.pending)
  await assert.rejects(f.begin(), /pending authorization file is invalid or has unsafe permissions/)
  await assert.rejects(f.finish(callback), /pending authorization file is invalid or has unsafe permissions/)
  assert.equal(existsSync(f.pending), false)
  assert.equal(existsSync(stored), true)
  assert.equal(f.options.issued, 0)
})

test('uses the issuing tunnel as a revocation fallback after a non-2xx from loopback', async (t) => {
  const f = await fixture(t)
  await f.authorize()
  const first = readCredential(f.stateDir)
  f.options.localRevocationStatus = 400
  await assert.rejects(f.authorize({ probe: async () => 'approval-required-invalid' }), /mode does not match/)
  assert.equal(readCredential(f.stateDir).generation, first.generation)
  assert.deepEqual(f.options.revocationAttempts, ['local', 'tunnel'])
  assert.equal(f.options.grants.size, 1)

  f.options.scopes = 'orchestration:read orchestration:operate'
  await assert.rejects(f.authorize(), /mode does not match/)
  assert.deepEqual(f.options.revocationAttempts.slice(2), ['local', 'tunnel'])
  f.options.scopes = undefined
  assert.equal((await f.authorize()).previousAuthorization, 'revoked')
  assert.deepEqual(f.options.revocationAttempts.slice(4), ['local', 'tunnel'])
  assert.equal(f.options.grants.size, 1)
})

test('rotates atomically, preserves the old grant on failure and wakes the driver on generation change', async (t) => {
  const { authorize, stateDir, options, origin, pending } = await fixture(t)
  await authorize()
  const path = credentialPath(stateDir)
  const old = readCredential(stateDir)
  const original = readFileSync(path, 'utf8')
  options.invalidCode = true
  await assert.rejects(authorize(), (error) => {
    assert.match(error.message, /code was rejected or expired/)
    assert.equal(error.message.includes('raw upstream diagnostic'), false)
    return true
  })
  assert.equal(existsSync(pending), false)
  assert.equal(readFileSync(path, 'utf8') === original, true)
  options.invalidCode = false
  await assert.rejects(
    authorize({
      probe: async () => {
        throw new Error('fixture health failure')
      },
    }),
    /fixture health failure/,
  )
  assert.equal(readFileSync(path, 'utf8') === original, true)
  assert.equal(options.revoked, 1)

  const driver = new T3Driver(
    {
      stateDir,
      t3InstanceId: 'fixture-instance',
      t3ProjectId: 'fixture-project',
      runtimeMode: 'auto',
    },
    origin,
  )
  let wakes = 0
  driver.bind({ reconcile: () => wakes++ })
  const signal = new AbortController().signal
  assert.equal((await driver.health(signal)).online, true)
  assert.equal(wakes, 1)
  const activeClient = new T3McpClient(origin, old, { isCurrent: () => readCredential(stateDir)?.generation === old.generation })
  await activeClient.discover()
  const next = await authorize({
    canRetire: async (previous, candidate) => {
      assert.equal(readCredential(stateDir).generation, previous.generation)
      assert.notEqual(candidate.generation, previous.generation)
      return true
    },
  })
  assert.equal(next.previousAuthorization, 'revoked')
  assert.equal(options.revoked, 2)
  assert.equal(options.grants.size, 1)
  assert.equal(readCredential(stateDir).retired, undefined)
  const calls = options.calls.length
  await assert.rejects(activeClient.call('orchestrator_capabilities', {}), /generation changed/)
  assert.equal(options.calls.length, calls)
  await assert.rejects(new T3McpClient(origin, old).discover(), /rejected \(401\)/)
  assert.equal((await driver.health(signal)).online, true)
  assert.equal(wakes, 2)
  await driver.health(signal)
  assert.equal(wakes, 2)
})

test('retains previous authorization until the run check permits revocation', async (t) => {
  const { authorize, stateDir, options } = await fixture(t)
  await authorize()
  const oldGeneration = readCredential(stateDir).generation
  assert.equal((await authorize({ canRetire: async () => false })).previousAuthorization, 'retained')
  assert.equal(readCredential(stateDir).retired.generation, oldGeneration)
  assert.equal(options.grants.size, 2)
  await assert.rejects(authorize({ canRetire: async () => false }), /still needed/)
  await authorize()
  assert.equal(options.grants.size, 1)
  assert.equal(options.revoked, 2)
})

test('requires private owned files and rejects directory and credential symlinks', async (t) => {
  const { authorize, root, stateDir } = await fixture(t)
  await authorize()
  const path = credentialPath(stateDir)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  for (const dir of [dirname(path), dirname(dirname(path))]) assert.equal(statSync(dir).mode & 0o777, 0o700)
  chmodSync(path, 0o644)
  assert.throws(() => readCredential(stateDir), /unsafe permissions/)
  chmodSync(path, 0o600)
  const saved = join(root, 'saved')
  renameSync(path, saved)
  symlinkSync(saved, path)
  assert.throws(() => readCredential(stateDir), /unsafe permissions/)
  await assert.rejects(authorize(), /unsafe permissions/)
  rmSync(path)
  renameSync(saved, path)
  renameSync(dirname(path), saved)
  symlinkSync(saved, dirname(path))
  assert.throws(() => readCredential(stateDir), /unsafe permissions/)
  await assert.rejects(authorize(), /directory must be private/)
})

test('checks expiry, 401, session, paging, schema drift, allowlist and request cancellation', async (t) => {
  const { authorize, stateDir, options, origin } = await fixture(t)
  await authorize()
  const active = readCredential(stateDir)
  assert.ok(credentialSummary({ ...active, expiresAt: Date.now() + 86400_000 }).warning)
  let client = new T3McpClient(origin, { ...active, expiresAt: Date.now() - 1 })
  await assert.rejects(client.discover(), /authorization expired/)
  options.grants.clear()
  client = new T3McpClient(origin, active)
  await assert.rejects(client.discover(), /rejected \(401\)/)
  options.grants.add(active.token)
  const count = options.calls.length
  await assert.rejects(client.call('t3_thread_archive', {}), /outside the adapter allowlist/)
  assert.equal(options.calls.length, count)
  options.missing = 't3_thread_interrupt'
  await assert.rejects(client.call('orchestrator_capabilities', {}), /t3_thread_interrupt/)
  assert.equal(options.calls.at(-1), 'tools/list')
  options.missing = undefined
  options.drift = (rows) => {
    rows.find((row) => row.name === 't3_thread_wait').inputSchema.properties.runId = { type: 'number' }
  }
  await assert.rejects(client.discover(), /t3_thread_wait.runId/)
  options.drift = undefined
  options.protocol = '2024-11-05'
  await assert.rejects(client.discover(), /protocol or tool capability changed/)
  options.protocol = '2025-06-18'
  options.paused = true
  await assert.rejects(client.discover(AbortSignal.timeout(50)), /timed out or canceled/)
  options.paused = false
  assert.equal((await client.call('orchestrator_capabilities', {})).runtimeMode, 'full-access')
  await client.close()
  assert.ok(options.modeLimits.length > 0)
  assert.ok(options.modeLimits.every((value) => value === undefined))
})

test('health checks the approved grant and instance support for the new-thread default', async (t) => {
  const { authorize, options, origin, stateDir } = await fixture(t)
  await authorize()
  const driver = new T3Driver(
    {
      stateDir,
      t3ProjectId: 'fixture-project',
      t3InstanceId: 'fixture-instance',
      runtimeMode: 'auto',
    },
    origin,
  )
  t.after(() => driver.close())
  const diagnostics = []
  driver.bind({ diagnose: (error) => diagnostics.push(error.message) })

  options.calls.length = 0
  assert.equal(readCredential(stateDir).mode, 'full-access')
  assert.equal((await driver.health(signal())).online, true)
  assert.equal(options.calls.filter((method) => method === 'tools/call').length, 1)
  assert.ok(options.modeLimits.every((value) => value === undefined))

  options.approvedMode = 'approval-required'
  await authorize()
  assert.equal(readCredential(stateDir).mode, 'approval-required')
  assert.equal((await driver.health(signal())).online, false)
  assert.equal(diagnostics.at(-1), 'T3 approved mode is below configured runtimeMode')
})

test('CLI discovers the plugin and reports a missing environment credential without an Agent argument (in-process main)', async (t) => {
  const { root, stateDir, home } = await fixture(t)
  const configPath = join(root, 'mesh.json')
  const agents = {
    fixture: { plugin: 't3', host: 'claude-code', connector: 'fixture', t3InstanceId: 'fixture-instance', t3ProjectId: 'fixture-project', runtimeMode: 'auto' },
  }
  writeFileSync(configPath, JSON.stringify({ schemaVersion: 'mesh.config/2', nodeId: 'fixture', alias: 'test', stateDir, agents }))
  const env = { PATH: process.env.PATH, HOME: home }
  // 参数解析、帮助文本与插件 CLI 在进程内经 transport main 调用；凭据状态仍走真实插件代码。
  const cmd = (...args) => cliMain(args)
  const help = await cmd('t3', 'auth', '--help')
  assert.match(help.stdout, /t3 auth login --config FILE \(--origin ORIGIN \| --callback URL\)/)
  assert.match(help.stdout, /t3 auth status --config FILE/)
  const status = JSON.parse((await cmd('t3', 'auth', 'status', '--config', configPath)).stdout)
  assert.equal(status.usable, false)
  assert.equal(status.mode, null)
  assert.equal(status.authOrigin, null)
  assert.match(status.lastHealth.credential, /missing/)
  await assert.rejects(cmd('t3', 'auth', 'status', '--config', configPath, '--agent', 'fixture'), /environment-scoped/)
  const loginArgs = ['t3', 'auth', 'login', '--config', configPath]
  const fakeCallback = 'http://127.0.0.1:49999/agent-mesh/t3/callback?code=synthetic-private-value'
  await assert.rejects(cmd(...loginArgs), /requires either --origin or --callback/)
  await assert.rejects(cmd(...loginArgs, '--origin', 'https://relay.invalid', '--callback', fakeCallback), (error) => {
    assert.match(error.message, /requires either --origin or --callback/)
    assert.equal(error.message.includes(fakeCallback), false)
    return true
  })
  for (const origin of ['http://127.0.0.1:3774', 'https://relay.invalid/foo/..', 'https://relay.invalid?', 'https://user@relay.invalid']) {
    await assert.rejects(cmd(...loginArgs, '--origin', origin), /must be an HTTPS origin/)
  }
  await assert.rejects(cmd(...loginArgs, '--callback', fakeCallback), (error) => {
    assert.match(error.message, /pending authorization is missing/)
    assert.equal(error.message.includes('synthetic-private-value'), false)
    return true
  })
  await assert.rejects(cmd('t3', 'auth', 'status', '--config', configPath, '--origin', 'https://relay.invalid'), /environment-scoped/)
  const registered = credentialStatus({ stateDir, db: join(stateDir, 'mesh.sqlite'), agents, peers: {} }, { configPath, plugins: runtimePlugin, env }).items
  assert.equal(registered.find((row) => row.id === 't3-oauth')?.status, 'missing')
  const twoProjects = { ...agents, second: { ...agents.fixture, connector: 'second', t3ProjectId: 'second-project' } }
  writeFileSync(configPath, JSON.stringify({ schemaVersion: 'mesh.config/2', nodeId: 'fixture', alias: 'test', stateDir, agents: twoProjects }))
  await assert.rejects(cmd('t3', 'auth', 'status', '--config', configPath), /must use the same project/)
  assert.throws(() => runtimePlugin('t3').configure({ ...agents.fixture, cwd: root }, {}), /from the configured project/)
})

function cache(f, host = 'claude-code', override = {}) {
  const agy = host === 'antigravity'
  const dsh = host === 'dsh'
  const checkedAt = new Date().toISOString()
  const driver = agy ? 'antigravity' : dsh ? 'acpRegistry' : 'claudeAgent'
  const root = join(f.home, '.t3', 'caches')
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'fixture-instance.json'),
    JSON.stringify({
      instanceId: 'fixture-instance',
      driver,
      enabled: true,
      installed: true,
      auth: { status: dsh ? 'unknown' : 'authenticated' },
      ...(dsh ? { status: 'ready' } : {}),
      checkedAt,
      models: [
        {
          slug: dsh ? '["gateway","deepseek-v4.1-flash"]' : 'fixture-model',
          ...(dsh ? { name: 'deepseek-v4.1-flash' } : { name: 'Fixture' }),
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                id: dsh ? 'reasoning_effort' : agy ? 'thought_level' : 'effort',
                type: 'select',
                options: dsh ? [{ id: '_t3/empty' }, { id: 'medium' }, { id: 'high' }] : [{ id: 'low' }, { id: 'high' }],
                currentValue: dsh ? '_t3/empty' : 'low',
              },
            ],
          },
        },
      ],
      ...override,
    }),
  )
}

test('Codex cache retains selectable reasoning levels and scopes the live subscription quota to all models', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-test-codex-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agent = { host: 'codex', t3InstanceId: 'fixture-instance', t3CachesDir: join(home, '.t3', 'caches') }
  const now = Date.now()
  const when = (ms) => new Date(now + ms).toISOString()
  cache({ home }, 'codex', {
    driver: 'codex',
    models: [
      {
        slug: 'gpt-6.2-sol',
        capabilities: { optionDescriptors: [{ id: 'reasoningEffort', type: 'select', currentValue: 'low', options: [{ id: 'low' }, { id: 'medium' }] }] },
      },
    ],
    usageLimits: {
      checkedAt: when(0),
      windows: [
        { id: 'primary', windowDurationMins: 300, usedPercent: 100, resetsAt: when(3_600_000) },
        { id: 'secondary', windowDurationMins: 10080, usedPercent: 35, resetsAt: when(86_400_000) },
      ],
    },
  })
  const [model] = (await models(agent, now)).models
  assert.deepEqual(
    model.efforts.map((e) => e.id),
    ['low', 'medium'],
  )
  assert.equal(model.defaultEffort, 'low')
  const scope = runtimePlugin('t3').modelQuotaScope(model, agent)
  const quota = await probeQuota('cloud/codex', agent)
  assert.deepEqual(
    quota.allowance.windows.map((w) => [w.window, w.remainingPercent]),
    [
      ['5h', 0],
      ['weekly', 65],
    ],
  )
  assert.equal(modelQuota(quota, scope, now).exhausted, true)
})

test('Antigravity cache splits Gemini and Claude/GPT subscription windows and scopes each model to its own pool', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-test-agy-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agent = { host: 'antigravity', t3InstanceId: 'fixture-instance', t3CachesDir: join(home, '.t3', 'caches') }
  const now = Date.now()
  const when = (ms) => new Date(now + ms).toISOString()
  // Window shape follows the live T3 cache (12-06): untouched windows carry no resetsAt.
  cache({ home }, 'antigravity', {
    driver: 'antigravity',
    models: [{ slug: 'gemini-4-neon' }, { slug: 'claude-opus-5-5' }, { slug: 'other-model' }],
    usageLimits: {
      checkedAt: when(0),
      windows: [
        { id: '3p-5h', kind: 'session', label: 'Claude and GPT models · 5-hour', usedPercent: 0, windowDurationMins: 300 },
        { id: 'gemini-5h', kind: 'session', label: 'Gemini Models · 5-hour', usedPercent: 100, resetsAt: when(3_600_000), windowDurationMins: 300 },
        { id: '3p-weekly', kind: 'weekly', label: 'Claude and GPT models · Weekly', usedPercent: 40, resetsAt: when(86_400_000), windowDurationMins: 10080 },
        { id: 'gemini-weekly', kind: 'weekly', label: 'Gemini Models · Weekly', usedPercent: 0.25, resetsAt: when(86_400_000), windowDurationMins: 10080 },
      ],
    },
  })
  const quota = await probeQuota('cloud/antigravity', agent)
  assert.equal(quota.ok, true)
  assert.deepEqual(
    quota.allowance.windows.map((w) => [w.category, w.window, w.remainingPercent, 'resetAt' in w]),
    [
      ['Gemini', '5h', 0, true],
      ['Gemini', 'weekly', 99, true],
      ['Claude·GPT', '5h', 100, false],
      ['Claude·GPT', 'weekly', 60, true],
    ],
  )
  const scopes = (await models(agent, now)).models.map((model) => runtimePlugin('t3').modelQuotaScope(model, agent))
  assert.deepEqual(scopes, [{ categories: ['Gemini'] }, { categories: ['Claude·GPT'] }, null])
  assert.equal(modelQuota(quota, scopes[0], now).exhausted, true)
  assert.equal(modelQuota(quota, scopes[1], now).exhausted, false)
  assert.equal(modelQuota(quota, scopes[2], now).exhausted, false)
})

test('subscription windows reject a missing reset time once usage has started', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-test-agy-reset-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agent = { host: 'antigravity', t3InstanceId: 'fixture-instance', t3CachesDir: join(home, '.t3', 'caches') }
  cache({ home }, 'antigravity', {
    driver: 'antigravity',
    usageLimits: {
      checkedAt: new Date().toISOString(),
      windows: [
        { id: 'gemini-5h', usedPercent: 10, windowDurationMins: 300 },
        { id: 'gemini-weekly', usedPercent: 0, windowDurationMins: 600 },
      ],
    },
  })
  assert.equal((await probeQuota('cloud/antigravity', agent)).ok, false)
})

// T3 有时超过 15 分钟才刷新一次额度缓存。缓存形状取自 cloud 实测（脱敏）。
test('quota cache checked 15 minutes to 6 hours ago still yields its windows, flagged stale; older or future-checked cache fails', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-test-t3-quota-stale-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agent = { host: 'claude-code', t3InstanceId: 'fixture-instance', t3CachesDir: join(home, '.t3', 'caches') }
  const now = Date.now()
  const when = (ms) => new Date(now + ms).toISOString()
  const write = (usageCheckedAt, primaryReset = when(4 * 3600_000)) =>
    cache({ home }, 'claude-code', {
      status: 'ready',
      checkedAt: when(-3 * 3600_000),
      usageLimits: {
        checkedAt: usageCheckedAt,
        windows: [
          { id: 'five_hour', usedPercent: 11, windowDurationMins: 300, resetsAt: primaryReset },
          { id: 'seven_day', usedPercent: 26, windowDurationMins: 10080, resetsAt: when(6 * 86400_000) },
        ],
      },
    })
  const minutes = (n) => when(-n * 60_000)
  const weekly = { window: 'weekly', remainingPercent: 74, resetAt: now + 6 * 86400_000 }

  // 10 分钟：新鲜，不带 stale
  write(minutes(10))
  const fresh = await probeQuota('cloud/claude', agent)
  assert.equal(fresh.ok, true)
  assert.equal('stale' in fresh, false)
  assert.equal('reason' in fresh, false)
  assert.deepEqual(
    fresh.allowance.windows.map((w) => [w.window, w.remainingPercent]),
    [
      ['5h', 89],
      ['weekly', 74],
    ],
  )

  // 20 分钟：照常解析两个窗口，标为旧值
  write(minutes(20))
  assert.deepEqual(await probeQuota('cloud/claude', agent), {
    ok: true,
    stale: true,
    reason: 'T3 额度缓存 20 分钟未刷新，显示上次有效值',
    allowance: {
      type: 'subscription',
      parsedAt: now - 20 * 60_000,
      windows: [{ window: '5h', remainingPercent: 89, resetAt: now + 4 * 3600_000 }, weekly],
    },
  })
  // 旧缓存里已过重置时间的窗口照旧丢弃
  write(minutes(20), when(-60_000))
  assert.deepEqual((await probeQuota('cloud/claude', agent)).allowance.windows, [weekly])

  // 6 小时是上限：5 小时 59 分仍是旧值（5h 窗口早已过重置时间，只剩周窗口），6 小时 1 分按没有有效额度处理
  write(minutes(5 * 60 + 59), when(-60_000))
  const oldest = await probeQuota('cloud/claude', agent)
  assert.equal(oldest.stale, true)
  assert.deepEqual(oldest.allowance.windows, [weekly])
  write(minutes(6 * 60 + 1))
  assert.deepEqual(await probeQuota('cloud/claude', agent), { ok: false, reason: '宿主缓存没有当前有效的订阅额度' })

  // 7 小时前、未来时间戳：失败
  write(when(-7 * 3600_000))
  assert.equal((await probeQuota('cloud/claude', agent)).ok, false)
  write(when(2 * 60_000))
  assert.equal((await probeQuota('cloud/claude', agent)).ok, false)
})

test('ACP registry cache with unknown login still lists models when the provider is ready', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-test-acp-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agent = { host: 'acp', t3InstanceId: 'fixture-instance', t3CachesDir: join(home, '.t3', 'caches') }
  const provider = { driver: 'acpRegistry', auth: { status: 'unknown' } }
  cache({ home }, 'acp', { ...provider, status: 'ready' })
  assert.equal((await models(agent)).source, 'host-cache')
  cache({ home }, 'acp', { ...provider, status: 'needs-auth' })
  await assert.rejects(models(agent), /identity, login or timestamp/)
})

test('DSH registry cache lists models with reasoning_effort levels and drops T3 placeholders', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'mesh-test-dsh-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const agent = { host: 'dsh', t3InstanceId: 'fixture-instance', t3CachesDir: join(home, '.t3', 'caches') }
  cache({ home }, 'dsh')
  const [model] = (await models(agent)).models
  assert.equal(model.id, '["gateway","deepseek-v4.1-flash"]')
  assert.equal(model.name, 'deepseek-v4.1-flash')
  assert.equal(model.default, true)
  assert.deepEqual(
    model.efforts.map((e) => e.id),
    ['medium', 'high'],
  )
  assert.equal(model.defaultEffort, undefined)
  assert.equal(runtimePlugin('t3').modelQuotaScope(model, agent), null)
  const quota = await probeQuota('laptop/dsh', agent)
  assert.deepEqual(quota, { ok: false, unsupported: true, reason: 'DSH 的额度属于背后的模型服务，宿主本身没有额度' })
  cache({ home }, 'dsh', { status: 'needs-auth' })
  await assert.rejects(models(agent), /identity, login or timestamp/)
  cache({ home }, 'dsh', { driver: 'claudeAgent' })
  await assert.rejects(models(agent), /identity, login or timestamp/)
})
const signal = () => new AbortController().signal
function deferred() {
  return Promise.withResolvers()
}

async function runtime(t, host = 'claude-code', waitRetryDelayMs = 1) {
  const f = await fixture(t)
  await f.authorize()
  cache(f, host)
  const agent = { host, stateDir: f.stateDir, t3InstanceId: 'fixture-instance', t3ProjectId: 'fixture-project', runtimeMode: 'auto' }
  const driver = new T3Driver(agent, f.origin, waitRetryDelayMs)
  t.after(() => driver.close())
  assert.equal((await driver.health(signal())).online, true)
  const threadId = 'fixture-thread'
  const thread = {
    threadId,
    projectId: 'fixture-project',
    providerInstanceId: 'fixture-instance',
    archived: false,
    runtimeMode: 'auto',
    model: 'fixture-model',
  }
  const calls = [],
    runs = new Map(),
    items = []
  const modes = { status: 'completed', afterInterrupt: 'interrupted' }
  const completedAt = '2026-11-28T14:44:30.583Z'
  const item = (runId, type, text, extra = {}) => ({
    itemId: String(items.length + 1),
    position: items.length + 1,
    type,
    text,
    runId,
    sourceThreadId: threadId,
    visibility: 'local',
    createdBy: type === 'assistant_message' ? 'agent' : null,
    creationSource: 'provider',
    status: 'completed',
    textTruncated: false,
    nextTextOffset: null,
    updatedAt: completedAt,
    ...extra,
  })
  f.options.handle = async (name, args, token) => {
    calls.push([name, args])
    if (name === 't3_thread_launch' || name === 't3_thread_send') {
      const runId = 'run-' + (runs.size + 1)
      runs.set(runId, { runId, completedAt, status: modes.status, providerInstanceId: thread.providerInstanceId, model: thread.model })
      if (modes.preamble) items.unshift(item(runId, 'assistant_message', modes.preamble))
      items.unshift(item(runId, 'assistant_message', modes.text ?? 'reply ' + runId))
      if (modes.requestType) items.unshift(item(runId, modes.requestType, null, { status: 'pending', creationSource: 'server' }))
      if (modes.error) items.unshift(item(runId, 'error', modes.error, { status: 'failed' }))
      if (modes.commandFailure) items.unshift(item(runId, 'command_execution', '$ false\ncommand failed', { status: 'failed' }))
      if (modes.dropReceipt) return undefined
      const ids = { threadId, runId, status: modes.status }
      return name === 't3_thread_launch'
        ? { ...ids, projectId: thread.projectId, modelSelection: args.modelSelection }
        : { ...ids, delivery: 'started', messageId: 'message-' + runId }
    }
    if (modes.oldGrantOnly && token !== modes.oldGrantOnly) return undefined
    if (name === 't3_thread_read') {
      if (modes.processUnavailable && args.view === 'activity' && args.afterPosition !== undefined) return undefined
      const matches = items.filter((row) =>
        args.itemId
          ? row.itemId === args.itemId
          : (args.view === 'activity' || row.type === 'assistant_message') &&
            (args.beforePosition === undefined || row.position < args.beforePosition) &&
            (args.afterPosition === undefined || row.position > args.afterPosition),
      )
      if (args.afterPosition !== undefined) matches.reverse()
      const page = matches
        .slice(0, args.limit)
        .sort((a, b) => a.position - b.position)
        .map((row) => {
          if (!modes.page || !row.text || row.type !== 'assistant_message') return row
          const offset = args.textOffset ?? 0
          const end = offset + modes.page
          return { ...row, text: row.text.slice(offset, end), textTruncated: end < row.text.length, nextTextOffset: end < row.text.length ? end : null }
        })
      return {
        thread,
        recentRuns: [...runs.values()].reverse().slice(0, args.runLimit),
        items: page,
        earlierPosition: page[0]?.position ?? null,
        nextPosition: page.at(-1)?.position ?? null,
        hasMore: matches.length > page.length,
      }
    }
    const run = runs.get(args.runId)
    if (!run) return undefined
    if (name === 't3_thread_interrupt') run.status = modes.afterInterrupt
    if (name === 't3_thread_wait') await modes.beforeWait?.(run)
    if (name === 't3_thread_wait' && modes.waitReply) return modes.waitReply(run)
    return { threadId, runId: run.runId, status: run.status, timedOut: run.status === 'waiting' }
  }
  const job = (overrides = {}) => {
    const trace = {}
    const request = {
      taskId: 'fixture-task',
      executionId: 'execution-' + (runs.size + 1),
      text: 'fixture prompt',
      binding: {},
      signal: signal(),
      checkpoint: (value) => {
        trace.checkpoint = value
      },
      progress: (value) => trace.progress?.(value),
      prepareDispatch: (value) => (trace.operation = { ...value, requestKey: request.executionId, runtimeSessionId: request.binding.runtimeSessionId }),
      acceptDispatch: (value) => {
        trace.receipt = value
      },
      ...overrides,
    }
    return { request, trace }
  }
  const reconcile = (trace, more = {}, observer = driver) =>
    observer.reconcile({
      taskId: 'fixture-task',
      executionId: trace.operation.requestKey,
      bindingId: 'fixture-binding',
      epoch: 1,
      text: 'fixture prompt',
      operation: trace.operation,
      receipt: trace.receipt,
      signal: signal(),
      ...more,
    })
  return { ...f, driver, agent, thread, calls, runs, modes, job, reconcile, items, item }
}

test('concurrent health calls share one probe and sequential health reads fresh capabilities', async (t) => {
  const f = await runtime(t)
  f.options.singleToolPage = true
  f.options.calls.length = 0
  f.options.capabilityCalls = 0
  const drivers = Array.from({ length: 4 }, () => new T3Driver(f.agent, f.origin))
  const results = await Promise.all(drivers.map((driver) => driver.health(signal())))
  assert.deepEqual(
    results.map((result) => result.online),
    [true, true, true, true],
  )
  assert.deepEqual(f.options.calls, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
  assert.equal(f.options.capabilityCalls, 1)
  f.options.approvedMode = 'approval-required'
  assert.equal((await drivers[0].health(signal())).online, false)
  assert.equal(f.options.capabilityCalls, 2)
})

test('aborting one health waiter leaves the shared probe available to the others', { timeout: 3000 }, async (t) => {
  const f = await runtime(t)
  const initialized = deferred(),
    release = deferred()
  f.options.beforeInitialize = async () => {
    initialized.resolve()
    await release.promise
  }
  f.options.calls.length = 0
  const controller = new AbortController()
  const first = f.driver.health(controller.signal)
  const others = Array.from({ length: 3 }, () => new T3Driver(f.agent, f.origin).health(signal()))
  await initialized.promise
  controller.abort()
  assert.equal((await first).online, false)
  release.resolve()
  assert.deepEqual(
    (await Promise.all(others)).map((result) => result.online),
    [true, true, true],
  )
  assert.equal(f.options.calls.filter((method) => method === 'initialize').length, 1)
})

for (const statuses of [[503], [503, 404], [503, 404, 503], [401], [200]]) {
  test('wait handles MCP responses ' + statuses.join(', '), async (t) => {
    const f = await runtime(t)
    const diagnostics = []
    f.driver.bind({ diagnose: (error) => diagnostics.push(error) })
    const { request, trace } = f.job()
    const remaining = [...statuses]
    const sessions = []
    f.options.beforeTool = (name, req, res, respond) => {
      if (name !== 't3_thread_wait') return false
      sessions.push(req.headers['mcp-session-id'])
      const status = remaining.shift()
      if (status === undefined) return false
      if (status === 200) {
        respond({ isError: true })
      } else {
        res.writeHead(status).end()
      }
      return true
    }
    f.options.calls.length = 0
    const retryCount = statuses[0] === 503 ? Math.min(statuses.length, 2) : 0
    if (statuses.length <= 2 && retryCount) {
      assert.equal((await f.driver.run(request)).state, 'completed')
      assert.equal(f.driver.online, true)
      assert.equal(diagnostics.length, retryCount)
    } else {
      await assert.rejects(f.driver.run(request), /Host operation could not be verified/)
      assert.equal(f.driver.online, false)
      assert.equal(diagnostics.length, retryCount + 1)
    }
    assert.equal(sessions.length, 1 + retryCount)
    assert.equal(new Set(sessions).size, sessions.length)
    assert.equal(f.options.calls.filter((method) => method === 'initialize').length, sessions.length)
    assert.equal(f.calls.filter(([name]) => name === 't3_thread_launch').length, 1)
    if (statuses.length === 3) {
      delete f.options.beforeTool
      assert.equal((await f.reconcile(trace)).result.state, 'completed')
    }
  })
}

for (const action of ['cancel', 'shutdown']) {
  test('wait retry backoff is interrupted by ' + action, { timeout: 3000 }, async (t) => {
    const f = await runtime(t, 'claude-code', 60_000)
    f.modes.status = 'waiting'
    const retry = deferred()
    f.driver.bind({ diagnose: (error) => retry.resolve(error) })
    f.options.beforeTool = (name, _req, res) => {
      if (name !== 't3_thread_wait') return false
      res.writeHead(503).end()
      delete f.options.beforeTool
      return true
    }
    const controller = new AbortController()
    const running = f.driver.run(f.job({ signal: controller.signal }).request)
    const outcome = action === 'cancel' ? running.then((result) => assert.equal(result.state, 'canceled')) : assert.rejects(running, { name: 'AbortError' })
    assert.equal((await retry.promise).kind, 'transport')
    if (action === 'cancel') controller.abort('cancel')
    else await f.driver.close()
    await outcome
    assert.equal(f.calls.filter(([name]) => name === 't3_thread_interrupt').length, action === 'cancel' ? 1 : 0)
  })
}

test('dispatches the instance default, resumes with queue and reads only the exact run text across chunks', async (t) => {
  const f = await runtime(t)
  f.modes.preamble = 'Running the read-only command.'
  f.modes.text = '甲乙丙丁，分块回读。'.repeat(2500)
  f.modes.page = 3000
  const first = f.job()
  assert.equal((await f.driver.run(first.request)).text, f.modes.text)
  const launch = f.calls.find(([name]) => name === 't3_thread_launch')[1]
  assert.deepEqual(launch.modelSelection, { instanceId: 'fixture-instance', model: 'fixture-model' })
  assert.deepEqual(launch.workspaceStrategy, { type: 'root' })
  assert.equal(launch.projectId, f.thread.projectId)
  assert.equal(launch.runtimeMode, 'auto')
  assert.equal(launch.clientRequestId, first.request.executionId)
  assert.equal(first.trace.receipt.runtimeTurnId, 'run-1')
  assert.equal(first.trace.checkpoint.model.id, 'fixture-model')
  assert.ok(f.calls.some(([, args]) => args.itemId && args.textOffset === 3000))
  f.modes.text = 'second reply'
  const second = f.job({ binding: { runtimeSessionId: first.trace.receipt.runtimeSessionId } })
  assert.equal((await f.driver.run(second.request)).text, 'second reply')
  assert.deepEqual(f.calls.find(([name]) => name === 't3_thread_send')[1], {
    threadId: f.thread.threadId,
    mode: 'queue',
    message: second.request.text,
    clientRequestId: second.request.executionId,
  })
  for (const patch of [{ archived: true }, { model: null }, { projectId: 'other' }, { providerInstanceId: 'other' }, { model: 'other' }]) {
    const snapshot = { ...f.thread }
    Object.assign(f.thread, patch)
    const rejected = f.job({ ...second.request, model: { id: 'fixture-model' } })
    await assert.rejects(f.driver.run(rejected.request), /restore its settings|Restore its settings/)
    Object.assign(f.thread, snapshot)
  }
  assert.equal(f.calls.filter(([name]) => name === 't3_thread_send').length, 1)
})

for (const cancel of [false, true]) {
  test(`synthetic online T3 continuation ${cancel ? 'is canceled on the new run' : 'persists the new receipt and selects its final'}`, async (t) => {
    const f = await runtime(t)
    const controller = new AbortController()
    const events = []
    const { request, trace } = f.job({ signal: controller.signal, transcript: (row) => events.push(row) })
    const first = 'run-1',
      second = 'run-2'
    const finish = cancel ? 'waiting' : 'completed'
    let waits = 0
    f.modes.waitReply = (run) => {
      if (run.runId === first && ++waits === 1) {
        f.runs.set(second, { ...run, runId: second, status: finish })
        f.items.unshift(
          f.item(second, 'notification', null, {
            createdBy: null,
            creationSource: null,
            itemId: 'turn-item:message:' + encodeURIComponent('message:restart-continuation:' + first),
          }),
        )
        f.items.unshift(f.item(second, 'assistant_message', 'continued process'))
        f.items.unshift(f.item(second, 'assistant_message', 'continued final'))
        if (cancel) controller.abort('cancel')
        return { threadId: f.thread.threadId, runId: first, status: 'cancelled', timedOut: true }
      }
      const current = f.runs.get(second)
      return { threadId: f.thread.threadId, runId: second, status: current.status, timedOut: current.status === 'waiting' }
    }
    const outcome = await f.driver.run(request)
    assert.equal(trace.receipt.runtimeTurnId, second)
    const interrupts = f.calls.filter(([name]) => name === 't3_thread_interrupt')
    if (cancel) {
      assert.equal(outcome.state, 'canceled')
      assert.deepEqual(interrupts, [['t3_thread_interrupt', { threadId: f.thread.threadId, runId: second }]])
    } else {
      assert.equal(outcome.state, 'completed')
      assert.equal(outcome.text, 'continued final')
      assert.ok(outcome.transcriptFinal.id)
      assert.ok(events.some((row) => row.display.text === 'continued process'))
      assert.ok(events.every((row) => row.id !== outcome.transcriptFinal.id))
      assert.deepEqual(interrupts, [])
    }
  })
}

test('resumes and reconciles with the current thread mode after a host-side mode change', async (t) => {
  const f = await runtime(t)
  const first = f.job()
  assert.equal((await f.driver.run(first.request)).state, 'completed')
  assert.equal(first.trace.receipt.reference.mode, 'auto')
  const binding = { runtimeSessionId: first.trace.receipt.runtimeSessionId }

  for (const [mode, expected] of [
    ['full-access', 'full-access'],
    ['approval-required', 'approval-required'],
    [undefined, 'auto'],
    ['unknown', 'auto'],
  ]) {
    f.thread.runtimeMode = mode
    f.modes.preamble = 'resumed run process ' + expected
    const events = []
    const { request, trace } = f.job({ binding, transcript: (row) => events.push(row) })
    const result = await f.driver.run(request)
    assert.equal(result.state, 'completed')
    assert.equal(trace.receipt.reference.mode, expected)
    assert.equal(result.text, 'reply ' + trace.receipt.runtimeTurnId)
    assert.deepEqual(
      events.map((row) => row.display.text),
      [f.modes.preamble],
    )

    const recovered = await f.reconcile(trace, {
      transcript: { read: () => [], deadline: performance.now() + 8000 },
    })
    assert.equal(recovered.state, 'settled')
    assert.equal(recovered.result.text, result.text)
    assert.equal(recovered.receipt.reference.mode, expected)
    assert.deepEqual(recovered.transcript.events, events)
  }

  assert.ok(f.options.modeLimits.every((value) => value === undefined))
})

for (const host of ['claude-code', 'antigravity']) {
  test(host + ' validates model and uses the instance effort option', async (t) => {
    const f = await runtime(t, host)
    const [listed] = (await f.driver.models()).models
    assert.deepEqual([listed.efforts, listed.defaultEffort], [[{ id: 'low' }, { id: 'high' }], 'low'])
    for (const [model, error] of [
      [{ id: 'unknown' }, /absent from the host instance catalog/],
      [{ id: 'fixture-model', effort: 'unknown' }, /reasoning level is absent/],
    ]) {
      const invalid = f.job({ model })
      await assert.rejects(f.driver.run(invalid.request), error)
      assert.equal(invalid.trace.operation, undefined)
    }
    f.modes.commandFailure = true
    const valid = f.job({ model: { id: 'fixture-model', effort: 'high' } })
    assert.equal((await f.driver.run(valid.request)).state, 'completed')
    assert.deepEqual(f.calls.find(([name]) => name === 't3_thread_launch')[1].modelSelection.options, {
      [host === 'antigravity' ? 'thought_level' : 'effort']: 'high',
    })
  })
}

test('dsh dispatches the ACP catalog slug with the reasoning_effort option and rejects placeholder levels', async (t) => {
  const f = await runtime(t, 'dsh')
  const slug = '["gateway","deepseek-v4.1-flash"]'
  const invalid = f.job({ model: { id: slug, effort: '_t3/empty' } })
  await assert.rejects(f.driver.run(invalid.request), /reasoning level is absent/)
  assert.equal(invalid.trace.operation, undefined)
  const valid = f.job({ model: { id: slug, effort: 'high' } })
  assert.equal((await f.driver.run(valid.request)).state, 'completed')
  const launch = f.calls.find(([name]) => name === 't3_thread_launch')[1]
  assert.deepEqual(launch.modelSelection, { instanceId: 'fixture-instance', model: slug, options: { reasoning_effort: 'high' } })
  assert.equal(valid.trace.checkpoint.model.id, slug)
})

test('maps terminal error text and converts a relative quota reset at the failed run time', async (t) => {
  const f = await runtime(t, 'antigravity')
  f.modes.status = 'failed'
  f.modes.error = 'Quota exhausted. Resets in 2h0m8s'
  assert.deepEqual(await f.driver.run(f.job().request), {
    state: 'failed',
    text: '',
    hostFinal: true,
    hostError: 'Quota exhausted. Resets in 2h0m8s (resets at 2026-11-28T16:44:38.583Z)',
  })
})

for (const [reason, afterInterrupt] of [['cancel', 'interrupted'], ['cancel', 'completed'], ['shutdown'], ['reconcile']]) {
  test('waiting stays active and handles ' + reason + ' with outcome ' + (afterInterrupt ?? 'unobserved'), async (t) => {
    const f = await runtime(t)
    f.modes.status = 'waiting'
    f.modes.afterInterrupt = afterInterrupt
    const notified = deferred(),
      release = deferred()
    f.modes.beforeWait = async () => {
      await setImmediate()
    }
    const controller = new AbortController()
    const { request, trace } = f.job({ signal: controller.signal })
    trace.progress = notified.resolve
    const result = f.driver.run(request)
    assert.match(await notified.promise, /waiting for input or approval/)
    f.modes.beforeWait = () => release.promise
    controller.abort(reason)
    release.resolve()
    if (reason === 'cancel') {
      assert.equal((await result).state, afterInterrupt === 'completed' ? 'completed' : 'canceled')
      assert.equal(f.calls.filter(([name]) => name === 't3_thread_interrupt').length, 1)
    } else {
      await assert.rejects(result)
      assert.equal(
        f.calls.some(([name]) => name === 't3_thread_interrupt'),
        false,
      )
    }
  })
}

for (const requestType of ['approval_request', 'user_input_request']) {
  test('a pending ' + requestType + ' for the exact running run sends the native waiting hint', async (t) => {
    const f = await runtime(t)
    f.modes.status = 'running'
    f.modes.requestType = requestType
    const { request, trace } = f.job()
    const hints = []
    trace.progress = (text) => {
      hints.push(text)
      f.runs.get('run-1').status = 'completed'
    }
    assert.equal((await f.driver.run(request)).state, 'completed')
    assert.equal(hints.length, 1)
    assert.match(hints[0], /waiting for input or approval/)
  })
}

test('new driver recovers by receipt and stays unknown for lost or inaccessible evidence', async (t) => {
  const f = await runtime(t)
  const first = f.job()
  assert.equal((await f.driver.run(first.request)).state, 'completed')
  const restarted = new T3Driver(f.agent, f.origin)
  t.after(() => restarted.close())
  assert.equal((await f.reconcile(first.trace, {}, restarted)).result.text, 'reply run-1')
  f.runs.get('run-1').status = 'waiting'
  assert.equal((await f.reconcile(first.trace, {}, restarted)).state, 'active')
  assert.equal((await f.reconcile(first.trace, { cancelIntent: { requestedAt: Date.now() } }, restarted)).result.state, 'canceled')
  f.modes.dropReceipt = true
  const lost = f.job({ binding: { runtimeSessionId: f.thread.threadId } })
  await assert.rejects(f.driver.run(lost.request), /could not be verified/)
  assert.equal((await f.reconcile(lost.trace)).state, 'unknown')
  f.options.grants.clear()
  assert.equal((await f.reconcile(first.trace)).state, 'unknown')
  assert.equal((await f.driver.health(signal())).online, false)
})

test('rotation blocks new dispatch and keeps the old grant for a run invisible to the new grant', async (t) => {
  const f = await runtime(t)
  const first = f.job()
  await f.driver.run(first.request)
  const current = readCredential(f.stateDir)
  const db = openDatabase(join(f.stateDir, 'mesh.sqlite'))
  t.after(() => db.close())
  db.exec('CREATE TABLE kv(bucket, key, value); CREATE TABLE tasks(id, agent)')
  db.prepare('INSERT INTO tasks VALUES (?, ?)').run('fixture-task', 'fixture-agent')
  db.prepare('INSERT INTO kv VALUES (?, ?, ?)').run(
    'attempts',
    first.request.executionId,
    JSON.stringify({
      taskId: 'fixture-task',
      phase: 'unknown',
      operation: first.trace.operation,
      receipt: first.trace.receipt,
    }),
  )
  const lock = rotationLock(f.stateDir)
  try {
    const blocked = f.job()
    await assert.rejects(f.driver.run(blocked.request), /could not be verified/)
    assert.equal(blocked.trace.operation, undefined)
    assert.equal(f.calls.filter(([name]) => name === 't3_thread_launch').length, 1)
  } finally {
    lock.close()
  }

  const checkOldRun = () => verifyPendingRuns(f.stateDir, current.generation, current, { 'fixture-agent': f.agent }, signal(), f.origin)
  f.modes.waitReply = (run) => ({
    threadId: f.thread.threadId,
    runId: run.runId,
    status: 'cancelled',
    timedOut: true,
  })
  assert.equal(await checkOldRun(), false)
  const next = { ...f.runs.get('run-1'), runId: 'run-2', status: 'completed' }
  f.runs.set(next.runId, next)
  f.items.unshift(
    f.item(next.runId, 'notification', null, {
      createdBy: null,
      creationSource: null,
      itemId: 'turn-item:message:' + encodeURIComponent('message:restart-continuation:run-1'),
    }),
  )
  f.modes.waitReply = () => ({
    threadId: f.thread.threadId,
    runId: next.runId,
    status: next.status,
    timedOut: false,
  })
  assert.equal(await checkOldRun(), true)
  delete f.modes.waitReply

  f.modes.oldGrantOnly = current.token
  let candidateChecked
  await f.authorize({
    canRetire: async (prev, candidate, abort) => {
      const count = f.calls.length
      const safe = await verifyPendingRuns(f.stateDir, prev.generation, candidate, { 'fixture-agent': f.agent }, abort, f.origin)
      candidateChecked = f.calls.slice(count).some(([name]) => name === 't3_thread_read')
      return safe
    },
  })
  assert.equal(candidateChecked, true)
  assert.equal((await f.driver.health(signal())).online, true)
  assert.equal(f.options.revoked, 0)
  const recovered = await f.reconcile(first.trace)
  assert.equal(recovered.result.text, 'reply run-1')
  db.exec('DELETE FROM kv')
  assert.equal((await f.driver.health(signal())).online, true)
  assert.equal(f.options.revoked, 1)
})

test('distinguishes an empty catalog, unavailable cache and current quota windows', async (t) => {
  const f = await runtime(t)
  const reset = (delta) => new Date(Date.now() + delta).toISOString()
  cache(f, 'claude-code', {
    models: [],
    modelsIncomplete: true,
    usageLimits: {
      checkedAt: reset(0),
      windows: [
        { id: 'five_hour', usedPercent: 25, resetsAt: reset(3600_000) },
        { id: 'seven_day', usedPercent: 10, resetsAt: reset(86400_000) },
      ],
    },
  })
  const catalog = await f.driver.models()
  assert.deepEqual(catalog.models, [])
  assert.equal(catalog.modelsIncomplete, true)
  assert.equal(catalog.catalog.complete, false)
  assert.equal(Date.parse(catalog.catalog.expiresAt) - Date.parse(catalog.catalog.checkedAt), 24 * 60 * 60_000)
  assert.equal(catalog.source, 'host-cache')
  const quota = await probeQuota('fixture-agent', f.agent)
  assert.equal(quota.ok, true)
  assert.deepEqual(
    quota.allowance.windows.map(({ window, remainingPercent }) => [window, remainingPercent]),
    [
      ['5h', 75],
      ['weekly', 90],
    ],
  )
  assert.equal((await probeQuota('fixture-agent', { ...f.agent, host: 'antigravity' })).ok, false)
  assert.equal((await probeQuota('fixture-agent', { ...f.agent, host: 'dsh' })).unsupported, true)
  rmSync(join(f.home, '.t3', 'caches', 'fixture-instance.json'))
  await assert.rejects(f.driver.models(), /cache could not be read/)
  assert.equal((await probeQuota('fixture-agent', f.agent)).ok, false)
})

test('接单 Agent 与宿主缓存的模型目录经本机和对端两条路都能查到', async (t) => {
  const f = await runtime(t)
  const mesh = await meshNode(t, {
    root: join(f.root, 'receiver'),
    plugins: hostPlugins,
    config: { stateDir: f.stateDir },
    agents: { fixture: { ...f.agent, plugin: 't3', connector: 'fixture', mcpCommand: '/bin/true' } },
    drivers: new Map([['fixture', f.driver]]),
  })
  const peer = await meshNode(t, { config: { nodeId: 'fixture-peer', alias: 'fixture-remote' } })
  link(peer, 'test', mesh, 'fixture')
  const localScope = { id: 'fixture-scope', agentId: 'fixture' }
  const local = await mesh.host.command(localScope, 'agents.list', {})
  assert.equal(local.agents.find((row) => row.ref === 'test/fixture').plugin, 't3')
  const remote = await rpc(mesh, null, 'mesh.node.agents')
  const row = remote.data.result.agents.find((agent) => agent.agentRef.agentId === 'fixture')
  assert.equal(row.plugin, 't3')
  assert.equal(row.online, true)
  assert.equal(row.capabilities.resume, true)
  for (const [node, scope] of [
    [mesh, localScope],
    [peer, { id: 'peer-scope', agentId: 'one' }],
  ]) {
    const models = await node.host.command(scope, 'models.list', { to: 'test/fixture' })
    assert.equal(models.source, 'host-cache')
    assert.equal(Object.hasOwn(models, 'catalog'), false)
    assert.equal(Object.hasOwn(models, 'agentCatalogs'), false)
    assert.equal(models.models[0].id, 'fixture-model')
  }
  await mesh.ctx.meshModels.catalog.syncAgent('fixture', f.driver)
  const observe = () => rpc(mesh, null, 'mesh.node.observe', { section: 'models' })
  assert.ok((await observe()).data.result.agentCatalogs.fixture.checkedAt)
  cache(f, 'claude-code', { models: [], modelsIncomplete: true })
  await mesh.ctx.meshModels.catalog.syncAgent('fixture', f.driver)
  const empty = (await observe()).data.result
  assert.equal(empty.agentCatalogs.fixture.complete, false)
  assert.equal(empty.models.length, 0)
  rmSync(join(f.home, '.t3', 'caches', 'fixture-instance.json'))
  await assert.rejects(mesh.ctx.meshModels.catalog.syncAgent('fixture', f.driver))
  assert.equal((await observe()).data.result.agentCatalogs.fixture.stale, true)
  cache(f, 'claude-code')
  const send = await rpc(mesh, 'fixture', 'SendMessage', taskRequest())
  const taskId = send.data.result.task.id
  assert.ok(taskId)
  const settled = await until(() => {
    const task = mesh.store.task(taskId)
    return task?.state === 'TASK_STATE_COMPLETED' && task
  })
  assert.equal(settled.value.artifacts[0].parts[0].text, 'reply run-1')
  assert.equal(JSON.stringify(settled.value).includes(f.thread.threadId), false)
  const recording = readFileSync(join(f.stateDir, 'transcripts', mesh.config.nodeId, taskId + '.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.equal(recording.find((event) => event.type === 'turn/start').data.model.id, 'fixture-model')
  assert.ok(recording.find((event) => event.type === 'turn/end').display.final.length)
  const publicList = await peer.host.command({ id: 'peer-scope', agentId: 'one' }, 'agents.list', {})
  assert.equal(publicList.agents.find((agent) => agent.ref === 'test/fixture').plugin, 't3')
})

test('a Mesh restart recovers the running receipt without another launch or native interrupt', { timeout: 15000 }, async (t) => {
  const f = await runtime(t)
  const mesh = await meshNode(t, {
    root: join(f.root, 'restart-node'),
    plugins: hostPlugins,
    config: { stateDir: f.stateDir },
    agents: { fixture: { ...f.agent, plugin: 't3', connector: 'fixture', mcpCommand: '/bin/true' } },
    drivers: new Map([['fixture', f.driver]]),
  })
  f.modes.status = 'running'
  const running = deferred(),
    unblock = deferred()
  f.modes.beforeWait = () => {
    running.resolve()
    return unblock.promise
  }
  const sent = await rpc(mesh, 'fixture', 'SendMessage', { ...taskRequest(), configuration: { returnImmediately: true } })
  const taskId = sent.data.result.task.id
  await running.promise
  assert.equal(mesh.store.task(taskId).state, 'TASK_STATE_WORKING')
  assert.equal(
    mesh.store.all('attempts').some((row) => row.receipt?.runtimeTurnId === 'run-1'),
    true,
  )
  try {
    await mesh.close()
  } finally {
    unblock.resolve()
  }
  f.runs.get('run-1').status = 'completed'
  const nextDriver = new T3Driver(f.agent, f.origin)
  const restarted = await new MeshNode(mesh.test.input, {
    instanceRoot: mesh.test.instanceRoot,
    drivers: new Map([['fixture', nextDriver]]),
    plugins: hostPlugins,
    env: { TEST_TOKEN: TOKEN },
  }).start()
  try {
    const settled = await until(() => {
      const task = restarted.store.task(taskId)
      return task?.state === 'TASK_STATE_COMPLETED' && task
    })
    assert.equal(settled.value.artifacts[0].parts[0].text, 'reply run-1')
    assert.equal(f.calls.filter(([name]) => name === 't3_thread_launch').length, 1)
    assert.equal(
      f.calls.some(([name]) => name === 't3_thread_interrupt'),
      false,
    )
    await f.stopHost()
    assert.equal((await nextDriver.health(signal())).online, false)
  } finally {
    await restarted.close()
  }
})

test('production driver collects terminal activity and preserves independent reply on activity failure', async (t) => {
  const f = await runtime(t)
  f.modes.preamble = 'visible preamble'
  f.modes.commandFailure = true
  const events = []
  const first = f.job({ transcript: (row) => events.push(row) })
  const result = await f.driver.run(first.request)
  assert.equal(result.text, 'reply run-1')
  assert.ok(result.transcriptFinal.id)
  assert.deepEqual(
    events.map((row) => row.type),
    ['assistant/message', 'tool/call', 'tool/result'],
  )
  assert.equal(events[1].display.arg, 'false')
  assert.equal(events[2].display.status, 'failed')
  assert.doesNotMatch(JSON.stringify(events), /command failed|run-1|fixture-thread/)

  f.modes.processUnavailable = true
  const second = f.job({ binding: { runtimeSessionId: f.thread.threadId } })
  assert.equal((await f.driver.run(second.request)).text, 'reply run-2')
  const settled = await f.reconcile(second.trace, {
    transcript: { read: () => events, deadline: performance.now() + 8000 },
  })
  assert.equal(settled.state, 'settled')
  assert.equal(settled.result.text, 'reply run-2')
  assert.equal(settled.transcript.events.length, 0)

  // A failure on the settlement read itself remains unconfirmed.
  f.options.grants.clear()
  assert.equal((await f.reconcile(second.trace)).state, 'unknown')
})

test('recovered activity compares durable snapshots and keeps concurrent attempts and cancel isolated', async (t) => {
  const f = await runtime(t)
  f.modes.preamble = 'process before restart'
  const first = f.job()
  const result = await f.driver.run(first.request)
  const second = f.job({ binding: { runtimeSessionId: f.thread.threadId } })
  await f.driver.run(second.request)
  f.runs.get('run-1').status = 'running'
  const active = await f.reconcile(first.trace, {
    transcript: { read: () => [], deadline: performance.now() + 8000 },
  })
  assert.equal(active.state, 'active')
  assert.deepEqual(
    active.transcript.events.map((row) => row.display.text),
    ['process before restart', 'reply run-1'],
  )

  const restarted = new T3Driver(f.agent, f.origin)
  t.after(() => restarted.close())
  const settled = await f.reconcile(
    first.trace,
    {
      cancelIntent: { requestedAt: Date.now() },
      transcript: { read: () => active.transcript.events, deadline: performance.now() + 8000 },
    },
    restarted,
  )
  assert.equal(settled.result.state, 'canceled')
  assert.deepEqual(settled.transcript.events, [])
  assert.equal(active.transcript.events.at(-1).id, result.transcriptFinal.id)
  assert.deepEqual(
    f.calls.filter(([name]) => name === 't3_thread_interrupt').map(([, args]) => args),
    [{ threadId: f.thread.threadId, runId: 'run-1' }],
  )
  assert.equal(f.runs.get('run-2').status, 'completed')
})

// Synthetic run state around the native steer acknowledgement and MCP business failure.
for (const delivery of ['steered', 'restarted']) {
  test(`running T3 waits for the ${delivery} run and ignores the user echo`, async (t) => {
    const f = await runtime(t)
    const readWait = deferred(),
      releaseWait = deferred()
    const { request, trace } = f.job()
    const events = []
    request.transcript = (row) => events.push(row)
    const runId = delivery === 'steered' ? 'run-1' : 'run-2'
    f.modes.beforeWait = async (run) => {
      if (run.runId !== 'run-1') return
      readWait.resolve()
      await releaseWait.promise
    }
    const originalHandle = f.options.handle
    f.options.handle = (name, args, token) => {
      if (name !== 't3_thread_send' || args.mode !== 'steer') return originalHandle(name, args, token)
      f.runs.set(runId, { ...f.runs.get('run-1'), runId, status: 'completed' })
      f.items.unshift(f.item(runId, 'user_message', args.message, { messageId: 'steer-message', createdBy: 'user', creationSource: 'mcp' }))
      f.items.unshift(f.item(runId, 'assistant_message', 'STEER-OK'))
      releaseWait.resolve()
      return { threadId: f.thread.threadId, messageId: 'steer-message', runId, status: 'running', delivery }
    }
    const running = f.driver.run(request)
    await readWait.promise
    const result = await f.driver.steer({ ...request, receipt: trace.receipt, requestKey: 'steer:execution-1:user-message' })
    assert.equal(result.delivery, delivery)
    assert.equal(result.receipt?.runtimeTurnId, delivery === 'restarted' ? runId : undefined)
    assert.equal((await running).text, 'STEER-OK')
    assert.ok(f.calls.some(([name, args]) => name === 't3_thread_wait' && args.runId === runId))
    assert.ok(events.every((event) => event.type !== 'user/message'))
    if (result.receipt) assert.equal((await f.reconcile({ ...trace, receipt: result.receipt })).result.text, 'STEER-OK')
    f.options.beforeTool = (name, _req, _res, respond) => {
      if (name !== 't3_thread_send') return false
      respond({
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              _tag: 'OrchestratorMcpFailure',
              code: 'thread_not_sendable',
              message: 'Thread fixture-thread has no running turn that can be steered. Send with mode: "auto" or "queue" to start a new turn there.',
            }),
          },
        ],
      })
      return true
    }
    await assert.rejects(
      f.driver.steer({ ...request, receipt: trace.receipt, requestKey: 'late' }),
      (e) => e.code === -32004 && e.reason === 'UNSUPPORTED' && /no running turn/.test(e.message),
    )
    assert.equal(f.driver.online, true)
  })
}

test('T3 host MCP binds clarification to the active dispatch and resumes the same thread', async (t) => {
  const f = await runtime(t)
  const mesh = await meshNode(t, {
    root: join(f.root, 'input'),
    plugins: hostPlugins,
    config: { stateDir: f.stateDir },
    agents: { fixture: { ...f.agent, plugin: 't3', connector: 'fixture', mcpCommand: '/bin/true' } },
    drivers: new Map([['fixture', f.driver]]),
  })
  const scope = mesh.ctx.meshSessions.hostScope('fixture', { agentId: 'fixture' })
  const command = (method, args = {}) => mesh.host.command(scope, method, args)
  assert.ok((await command('session.info')).tools.some(({ name }) => name === 'agent_mesh_request_input'))
  const questions = [
    {
      id: 'which',
      kind: 'single',
      prompt: '选环境',
      options: [
        { id: 'a', label: '测试' },
        { id: 'b', label: '预览' },
      ],
      recommended: 'a',
    },
  ]
  await assert.rejects(command('task.request_input', { questions, turn: 'unknown' }), { code: -32004 })
  let token
  f.modes.beforeWait = async () => {
    delete f.modes.beforeWait
    token = /turn="([^"]+)"/.exec(f.calls.find(([name]) => name === 't3_thread_launch')[1].message)[1]
    assert.equal((await command('task.request_input', { turn: token, questions })).status, 'recorded')
  }
  const owner = { id: 'caller', agentId: 'fixture' }
  const first = await mesh.host.command(owner, 'task.send', {
    to: 'test/fixture',
    text: '检查环境',
    model: { id: 'fixture-model', effort: 'high' },
    waitMs: 5000,
  })
  const ref = first.delegationRef
  const get = () => mesh.host.command(owner, 'task.get', { ref })
  const paused = await until(async () => {
    const r = await get()
    return r.disposition === 'input-required' && r
  })
  assert.deepEqual(paused.task.metadata.mesh.questions, questions)
  assert.match(paused.task.status.message.parts[0].text, /选环境[\s\S]*测试/)
  await assert.rejects(command('task.request_input', { questions, turn: token }), { code: -32004 })
  await mesh.host.command(owner, 'task.input', { ref, text: '选环境 → 测试', waitMs: 5000 })
  const done = await until(async () => {
    const r = await get()
    return r.disposition === 'completed' && r
  })
  assert.equal(done.task.metadata.mesh.questions, undefined)
  assert.equal(f.calls.filter(([name]) => name === 't3_thread_launch').length, 1)
  const sent = f.calls.find(([name]) => name === 't3_thread_send')[1]
  assert.equal(sent.threadId, f.thread.threadId)
  assert.match(sent.message, /选环境 → 测试/)
  assert.ok(!sent.message.includes(token))
})
