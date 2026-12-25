import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { nodeAuthorizations } from '../../../apps/web/src/model/overview-model.js'
import { probeQuota } from '../../../packages/adapter/adapter-t3/lib/models.js'
import { refreshUsage, UsageRefreshError } from '../../../packages/adapter/adapter-t3/lib/usage-refresh.js'
import { createUsageSchedule } from '../../../packages/adapter/adapter-t3/lib/usage-schedule.js'
import { issueUsageToken, readUsageToken, usageTokenPath } from '../../../packages/adapter/adapter-t3/lib/usage-token.js'
import { QuotaManager } from '../../../packages/collab/models/lib/quota.js'

const exec = promisify(execFile)
const placeholder = 'test-token-placeholder'
const ref = 'local/claude'
const agent = { plugin: 't3', host: 'claude-code', runtimeMode: 'approval-required', connector: 'claude', t3InstanceId: 'claudeAgent', t3ProjectId: 'fixture' }

// Synthetic T3 CLI process with the native session list shape.
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'mesh-test-t3-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const command = join(root, 't3')
  const ledger = join(root, 'ledger.json')
  const config = join(root, 'mesh.json')
  await writeFile(
    config,
    JSON.stringify({ schemaVersion: 'mesh.config/2', nodeId: 'local', alias: 'local', stateDir, t3UsageRefresh: { command }, agents: { claude: agent } }),
  )
  await writeFile(
    command,
    '#!' +
      process.execPath +
      '\n' +
      'const ledger = ' +
      JSON.stringify(ledger) +
      ';\n' +
      'const fixtureToken = ' +
      JSON.stringify(placeholder) +
      ';\n' +
      String.raw`
const fs = require('node:fs');
const [auth, session, action, ...args] = process.argv.slice(2);
const sessions = fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger)) : { next: 1, active: [], revoked: [] };
const after = key => args[args.indexOf(key) + 1];
if (auth !== 'auth' || session !== 'session') process.exit(3);
if (action === 'issue') {
  if (args.filter(v => v === '--scope').length !== 1 ||
      after('--scope') !== 'orchestration:read' || !args.includes('--token-only')) process.exit(3);
  if (fs.existsSync(ledger + '.fail')) {
    console.error(fixtureToken);
    console.log(fixtureToken);
    process.exit(4);
  }
  const now = Date.now();
  sessions.active.push({ sessionId: 'session-' + sessions.next++, method: 'bearer-access-token',
    scopes: ['orchestration:read'], client: { label: after('--label'), deviceType: 'bot' },
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + Number(after('--ttl').slice(0, -1)) * 86400000).toISOString() });
  console.log(fixtureToken);
} else if (action === 'list') {
  if (!args.includes('--json')) process.exit(3);
  console.log(JSON.stringify(fs.existsSync(ledger + '.empty') ? [] : sessions.active));
} else if (action === 'revoke') {
  if (!sessions.active.some(row => row.sessionId === args[0])) process.exit(3);
  sessions.active = sessions.active.filter(row => row.sessionId !== args[0]);
  sessions.revoked.push(args[0]);
}
fs.writeFileSync(ledger, JSON.stringify(sessions));
`,
    { mode: 0o700 },
  )
  const cli = async (...args) => {
    const { stdout, stderr } = await exec(process.execPath, ['bin/agent-mesh.mjs', 't3', 'usage-token', ...args, '--config', config])
    assert.equal((stdout + stderr).includes(placeholder), false)
    return JSON.parse(stdout)
  }
  return { root, stateDir, command, ledger, cli }
}

test('usage-token CLI issues, reports metadata privately, replaces and revokes', async (t) => {
  const { stateDir, ledger, cli } = await workspace(t)
  assert.deepEqual(await cli('status'), { configured: false, expiresAt: null, sessionId: null })
  const issued = await cli('issue', '--ttl', '1d', '--dev')
  assert.deepEqual(Object.keys(issued), ['issued', 'expiresAt', 'sessionId'])
  assert.equal(issued.sessionId, 'session-1')
  const grant = readUsageToken(stateDir)
  assert.equal(grant.token === placeholder && grant.label === 'agent-mesh-usage-refresh-dev', true)
  assert.equal(grant.expiresAt - grant.issuedAt, 86_400_000)
  assert.equal((await stat(usageTokenPath(stateDir))).mode & 0o777, 0o600)
  for (const dir of [join(stateDir, 'credentials'), join(stateDir, 'credentials', 't3')]) assert.equal((await stat(dir)).mode & 0o777, 0o700)
  assert.deepEqual(await cli('status'), { configured: true, expiresAt: issued.expiresAt, sessionId: issued.sessionId })
  await assert.rejects(cli('issue'), (error) => /--force/.test(error.stderr))
  await writeFile(ledger + '.fail', '')
  await assert.rejects(cli('issue', '--force'), (error) => !(error.stdout + error.stderr).includes(placeholder) && /额度凭证命令执行失败/.test(error.stderr))
  assert.equal((await cli('status')).sessionId, 'session-1')
  await rm(ledger + '.fail')
  assert.equal((await cli('issue', '--force')).sessionId, 'session-2')
  assert.deepEqual(await cli('revoke'), { revoked: true, sessionId: 'session-2' })
  assert.deepEqual(JSON.parse(await readFile(ledger)).revoked, ['session-1', 'session-2'])
  assert.equal((await cli('status')).configured, false)
})

test('usage-token can recover a missing session id on revoke', async (t) => {
  const { ledger, cli } = await workspace(t)
  await writeFile(ledger + '.empty', '')
  assert.equal((await cli('issue')).sessionId, null)
  await rm(ledger + '.empty')
  assert.deepEqual(await cli('revoke'), { revoked: true, sessionId: 'session-1' })
  assert.deepEqual(JSON.parse(await readFile(ledger)).revoked, ['session-1'])
})

// Synthetic loopback WebSocket using the T3 Effect JSON frame shape.
async function mockSocket(t, options = {}) {
  const captures = { request: null, pong: false }
  const sockets = new Set()
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/api/auth/websocket-ticket/rpc' || request.headers.authorization !== 'Bearer ' + placeholder) {
      response.writeHead(400).end()
      return
    }
    response.writeHead(options.ticketStatus ?? 200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ ticket: 'fixture-ticket' }))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (request, socket) => {
    socket.on('error', () => {})
    assert.equal(request.url, '/ws?orchestrationProtocol=2&wsTicket=fixture-ticket')
    if (options.upgradeStatus) {
      socket.end('HTTP/1.1 ' + options.upgradeStatus + ' Forbidden\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: ' + accept, '', ''].join('\r\n'))
    const send = (data) => {
      const payload = Buffer.from(data)
      assert.ok(payload.length < 126)
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]))
    }
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 6) {
        const opcode = buffer[0] & 0x0f
        const length = buffer[1] & 0x7f
        const offset = length === 126 ? 4 : 2
        if (buffer.length < offset + 4) return
        const size = length === 126 ? buffer.readUInt16BE(2) : length
        if (buffer.length < offset + 4 + size) return
        const frame = Buffer.from(buffer.subarray(offset + 4, offset + 4 + size))
        for (let i = 0; i < size; i++) frame[i] ^= buffer[offset + (i % 4)]
        buffer = buffer.subarray(offset + 4 + size)
        if (opcode !== 1) continue
        const value = JSON.parse(frame)
        if (value._tag === 'Pong') {
          captures.pong = true
          const exit = { _tag: 'Exit', requestId: captures.request.id, exit: { _tag: 'Success', value: { providers: [] } } }
          send(JSON.stringify([{ _tag: 'Pong' }, exit]))
        } else if (value._tag === 'Request') {
          captures.request = value
          if (options.invalid) send('{invalid-json')
          else if (!options.noReply) send('{"_tag":"Ping"}')
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(resolve)
      }),
  )
  return { captures, origin: 'http://127.0.0.1:' + server.address().port }
}

test('read-only ticket and single-instance Effect RPC round trip', async (t) => {
  const { origin, captures } = await mockSocket(t)
  assert.equal(await refreshUsage({ token: placeholder, instanceId: 'claudeAgent', origin }), 'Exit')
  assert.equal(captures.pong, true)
  assert.deepEqual(captures.request, {
    _tag: 'Request',
    id: 0,
    tag: 'server.refreshProviders',
    payload: { limitsOnly: true, fresh: true, instanceId: 'claudeAgent' },
    headers: [],
  })
})

for (const [name, setup, kind] of [
  ['ticket 401', { ticketStatus: 401 }, 'credential'],
  ['upgrade 403', { upgradeStatus: 403 }, 'credential'],
  ['timeout', { noReply: true }, 'timeout'],
  ['illegal frame', { invalid: true }, 'protocol'],
  ['HTTP 429', { ticketStatus: 429 }, 'rate-limited'],
])
  test('T3 usage refresh classifies ' + name, async (t) => {
    const { origin } = await mockSocket(t, setup)
    await assert.rejects(
      refreshUsage({ token: placeholder, origin, timeoutMs: 600 }),
      (error) => error instanceof UsageRefreshError && error.kind === kind && !error.message.includes(placeholder),
    )
  })

function scheduler(t, workspace, overrides = {}, context = {}) {
  let tick
  let now = Date.now()
  let delay
  const diagnostics = []
  const abort = new AbortController()
  const schedule = createUsageSchedule(
    {
      config: { t3UsageRefresh: { command: workspace.command } },
      node: 'local',
      stateDir: workspace.stateDir,
      agents: { [ref]: agent },
      signal: abort.signal,
      diagnose: (message) => diagnostics.push(message),
      invalidate: () => {},
      ...context,
    },
    {
      now: () => now,
      random: () => 0.5,
      log: () => {},
      setTimer(fn, ms) {
        tick = fn
        delay = ms
        return () => {}
      },
      ...overrides,
    },
  )
  t.after(async () => {
    abort.abort()
    await schedule.close()
  })
  const round = async (advance = 0) => {
    now += advance
    schedule.start()
    tick()
    await schedule.close()
  }
  return {
    schedule,
    round,
    diagnostics,
    tick: () => tick(),
    delay: () => delay,
    advance: (ms) => {
      now += ms
    },
  }
}

test('jitter, no overlap, stale single-instance throttle and quota invalidation after disk write', async (t) => {
  const work = await workspace(t)
  await issueUsageToken(work)
  const caches = join(work.root, 'caches')
  await mkdir(caches)
  const claude = { ...agent, t3CachesDir: caches }
  // Real cloud Claude cache structure with synthetic timestamps, percentages and credits.
  const fixture = new URL('../../fixtures/t3-usage-cache-claude.json', import.meta.url)
  const record = JSON.parse(await readFile(fixture, 'utf8'))
  const stamp = (checkedAt, usedPercent) => {
    record.checkedAt = record.usageLimits.checkedAt = new Date(checkedAt).toISOString()
    record.usageLimits.windows[0].usedPercent = usedPercent
    for (const window of record.usageLimits.windows) window.resetsAt = new Date(checkedAt + window.windowDurationMins * 60_000 - 1000).toISOString()
    return writeFile(join(caches, 'claudeAgent.json'), JSON.stringify(record))
  }
  await stamp(Date.now() - 16 * 60_000, 30)
  let allowWrite
  const firstRefresh = Promise.withResolvers()
  const calls = []
  const invalidated = []
  const logs = []
  const { schedule, round, tick, delay, diagnostics, advance } = scheduler(
    t,
    work,
    {
      log: (line) => logs.push(line),
      refresh: async ({ instanceId }) => {
        calls.push(instanceId ?? 'all')
        if (calls.length === 1)
          await new Promise((resolve) => {
            allowWrite = resolve
            firstRefresh.resolve()
          })
        await stamp(Date.now() + calls.length, 20)
        return 'Exit'
      },
    },
    {
      agents: { [ref]: claude, 'local/coder': { ...claude, host: 'acp' }, 'local/dsh': { ...claude, host: 'dsh' } },
      invalidate: (id) => {
        invalidated.push(id)
        manager.invalidate(id)
      },
    },
  )
  const manager = new QuotaManager({ quotaRows: { t3: { probe: probeQuota } }, onStale: (id) => schedule.stale(id) })
  schedule.start()
  assert.equal(delay(), 90_000)
  schedule.stale('local/coder')
  schedule.stale('local/dsh')
  assert.equal(calls.length, 0)
  assert.equal((await manager.getQuota(ref, claude)).stale, true)
  await firstRefresh.promise
  tick()
  assert.equal(delay(), 630_000)
  schedule.stale(ref)
  assert.deepEqual(calls, ['claudeAgent'])
  assert.equal(manager.cachedQuotas.has(ref), true)
  allowWrite()
  await schedule.close()
  assert.deepEqual(invalidated, [ref])
  assert.equal(manager.cachedQuotas.has(ref), false)
  const fresh = await manager.getQuota(ref, claude)
  assert.equal(fresh.stale, undefined)
  assert.ok(fresh.allowance.windows.some((window) => window.remainingPercent === 80))
  schedule.start()
  schedule.stale(ref)
  assert.deepEqual(calls, ['claudeAgent'])
  advance(5 * 60_000)
  await round()
  assert.deepEqual(calls, ['claudeAgent', 'all'])
  assert.deepEqual(invalidated, [ref, ref])
  assert.equal(logs.length, 2)
  assert.deepEqual(diagnostics, [])
})

test('startup schedules a full refresh in 60–120 seconds before steady intervals', async (t) => {
  const work = await workspace(t)
  await issueUsageToken(work)
  let sample = 0
  const calls = []
  const { schedule, tick, delay, diagnostics } = scheduler(t, work, {
    random: () => sample,
    refresh: async ({ instanceId }) => {
      calls.push(instanceId)
      return 'Exit'
    },
    waitForCaches: async () => [ref],
  })
  schedule.start()
  assert.equal(delay(), 60_000)
  await schedule.close()
  sample = 1 - Number.EPSILON
  schedule.start()
  assert.equal(delay(), 120_000)
  assert.deepEqual(calls, [])
  tick()
  assert.equal(delay(), 660_000)
  await schedule.close()
  assert.deepEqual(calls, [undefined])
  assert.deepEqual(diagnostics, [])
})

test('a provider throttled after a recent T3 refresh stays healthy', async (t) => {
  const work = await workspace(t)
  await issueUsageToken(work)
  const id = 'antigravity'
  const agyRef = 'local/' + id
  const path = join(work.root, id + '.json')
  let now = Date.now()
  const logs = []
  const { schedule, round, diagnostics } = scheduler(
    t,
    work,
    {
      now: () => now,
      log: (line) => logs.push(line),
      refresh: async () => 'Exit',
      waitForCaches: async () => [],
    },
    {
      agents: { [agyRef]: { ...agent, host: id, t3InstanceId: id, t3CachesDir: work.root } },
      invalidate: (ref) => assert.fail('Unexpected invalidation of ' + ref),
    },
  )
  for (const age of [60_000, 300_000]) {
    await writeFile(path, JSON.stringify({ instanceId: id, usageLimits: { checkedAt: new Date(now - age).toISOString() } }))
    await round()
    now += 600_000
  }
  assert.equal(logs.length, 2)
  assert.ok(logs.every((line) => line.includes('成功')))
  assert.deepEqual(diagnostics, [])
  assert.equal(schedule.authorizations().length, 1)
})

test('consecutive cache misses alert per instance and advancement clears that instance', async (t) => {
  const work = await workspace(t)
  await issueUsageToken(work)
  const agyRef = 'local/antigravity'
  let advanced = [agyRef]
  const { schedule, round, diagnostics, advance } = scheduler(
    t,
    work,
    {
      refresh: async () => 'Exit',
      waitForCaches: async (targets) => advanced.filter((id) => targets.has(id)),
    },
    {
      agents: {
        [ref]: { ...agent, t3CachesDir: work.root },
        [agyRef]: { ...agent, host: 'antigravity', t3InstanceId: 'antigravity', t3CachesDir: work.root },
      },
    },
  )
  const alert = () => schedule.authorizations().find((item) => item.id === 't3-usage-refresh-failure')

  await round()
  assert.equal(alert(), undefined)
  advanced = [ref]
  await round(600_000)
  assert.equal(alert(), undefined, 'misses from different instances must not add up')
  assert.deepEqual(diagnostics, [])

  await round(600_000)
  assert.match(alert()?.message, /额度缓存更新时间未前进/)
  assert.equal(diagnostics.length, 1)
  assert.match(diagnostics[0], /antigravity/)

  advance(300_000)
  schedule.start()
  schedule.stale(ref)
  await schedule.close()
  assert.ok(alert(), 'refreshing Codex must not clear the Antigravity alert')
  await round(600_000)
  assert.equal(diagnostics.length, 1, 'a persistent miss must not duplicate the diagnostic')

  advanced = [ref, agyRef]
  await round(600_000)
  assert.equal(alert(), undefined)
  advanced = [ref]
  await round(600_000)
  assert.equal(alert(), undefined, 'the first miss after recovery must be silent')
  assert.equal(diagnostics.length, 1)
})

test('missing credential produces one attention alert without contacting T3', async (t) => {
  const work = await workspace(t)
  let called = false
  const { schedule, round, diagnostics } = scheduler(t, work, {
    refresh: async () => {
      called = true
      return 'Exit'
    },
  })
  await round()
  const [alert] = nodeAuthorizations({ authorizations: schedule.authorizations() })
  assert.equal(alert.text, '本节点未配置 T3 额度刷新凭证')
  assert.equal(schedule.authorizations().length, 1)
  assert.equal(called, false)
  assert.deepEqual(diagnostics, [])
  const context = {
    config: {},
    node: 'local',
    stateDir: work.stateDir,
    signal: AbortSignal.timeout(1000),
    invalidate() {},
    diagnose() {},
    agents: { cb: { ...agent, host: 'acp' }, dsh: { ...agent, host: 'dsh' } },
  }
  assert.equal(createUsageSchedule(context), undefined)
  assert.equal(createUsageSchedule({ ...context, config: { t3UsageRefresh: { enabled: false } }, agents: { [ref]: agent } }), undefined)
})

test('automatically renews near expiry using a real mock CLI process and revokes the old session', async (t) => {
  const work = await workspace(t)
  await issueUsageToken({ ...work, ttl: '1d', dev: true })
  let requests = 0
  const { schedule, round, diagnostics } = scheduler(t, work, {
    refresh: async () => {
      requests++
      return 'Exit'
    },
    waitForCaches: async () => [ref],
  })
  assert.equal(nodeAuthorizations({ authorizations: schedule.authorizations() })[0].level, 'warn')
  await round()
  assert.equal(requests, 1)
  assert.equal(readUsageToken(work.stateDir).sessionId, 'session-2')
  assert.equal(readUsageToken(work.stateDir).label, 'agent-mesh-usage-refresh-dev')
  assert.deepEqual(JSON.parse(await readFile(work.ledger)).revoked, ['session-1'])
  assert.deepEqual(diagnostics, [])
})

test('401/403 triggers 30-minute backoff and renewal failure retries after six hours', async (t) => {
  const work = await workspace(t)
  await issueUsageToken({ ...work, ttl: '1d' })
  let requests = 0
  let renewals = 0
  const { schedule, round, diagnostics } = scheduler(t, work, {
    renew: async () => {
      renewals++
      throw new Error(placeholder)
    },
    refresh: async () => {
      requests++
      throw new UsageRefreshError('credential')
    },
  })
  await round()
  await round(29 * 60_000)
  assert.deepEqual([requests, renewals], [1, 1])
  assert.match(schedule.authorizations()[1].message, /授权失败/)
  await round(60_000)
  assert.deepEqual([requests, renewals], [2, 1])
  await round(330 * 60_000)
  assert.deepEqual([requests, renewals], [3, 2])
  assert.ok(diagnostics.every((message) => message.startsWith('local ') && !message.includes(placeholder)))
})
