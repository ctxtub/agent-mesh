// 控制台服务端与页面加载：HTTP 控制台、总览、渐进加载、刷新、状态、离线、加载总线、懒路由。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { WEB_DIST } from '@agent-mesh/infra/paths'
import { S } from '@agent-mesh/kernel/a2a'
import { connect } from '@agent-mesh/sdk'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WebConsole } from '../apps/web/lib/index.js'
import { livePill, liveTip, nodeFreshness } from '../apps/web/src/app/freshness.js'
import { parseShortcut } from '../apps/web/src/app/shortcuts.js'
import { errorBoxes, nodeAlias, nodeIdentity, offlineBoxes, refShortName, registerNodeAliases } from '../apps/web/src/lib/api.js'
import { fmtTime } from '../apps/web/src/lib/format.js'
import { getHeaderAction, setHeaderAction, subscribeHeaderAction } from '../apps/web/src/lib/header-action-bus.js'
import { createHealth } from '../apps/web/src/lib/health.js'
import { CHUNK_RELOAD_KEY, CHUNK_RELOAD_PARAM, chunkLoader, lazyFrom, loadChunk, reloadForStaleChunk } from '../apps/web/src/lib/lazy-route.js'
import { foregroundTracker, isLoading } from '../apps/web/src/lib/loading-bus.js'
import { mergeNodeResult, orderedNodes } from '../apps/web/src/lib/progressive-meshes.js'
import { createRequestCache, requestKey } from '../apps/web/src/lib/request-cache.js'
import { ASSISTANT, AUTO_SYNC, LOCAL_CALLER, OPERATOR } from '../apps/web/src/lib/roles.js'
import { QUOTA_REMAINING_BAD, QUOTA_REMAINING_WARN, statusEmpty, statusOf, windowLabel } from '../apps/web/src/lib/status.js'
import { taskSources } from '../apps/web/src/model/conversation-model.js'
import {
  AUTH_EXPIRING_SOON_MS,
  mergeAgentRows,
  nodeAuthorizations,
  nodeTrouble,
  quotaLevel,
  sectionState,
  windowName,
  windowText,
} from '../apps/web/src/model/overview-model.js'
import { isBehind } from '../apps/web/src/model/version-skew.js'
import { hasCode, webSource } from './helpers/web-source.mjs'
import { link, node, operator, request, rpc, TOKEN, taskCommand, until } from './helpers.mjs'

// ===== web-console =====
{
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
  const post = (url, body, headers = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

  test('authenticated node observation serves node sections without a separate grant', async (t) => {
    const n = await node(t)
    assert.equal((await rpc(n, null, 'mesh.node.observe', { section: 'info' }, 'wrong')).status, 401)
    const info = await rpc(n, null, 'mesh.node.observe', { section: 'info' })
    assert.equal(info.data.result.nodeId, 'node-test')
    if (process.platform === 'linux') assert.equal(info.data.result.device, 'server')
    assert.equal((await rpc(n, null, 'mesh.node.observe', { section: 'nope' })).data.error.code, -32602)
  })

  test('observation sections cover received tasks, task detail, events and audit paging', async (t) => {
    const n = await node(t)

    const sent = await rpc(n, 'one', 'SendMessage', request('observe-me'))
    const task = sent.data.result.task
    const tasks = await rpc(n, null, 'mesh.node.observe', { section: 'tasks', kind: 'received' })
    const item = tasks.data.result.items.find((i) => i.id === task.id)
    assert.equal(item.agent, 'one')
    assert.equal(item.owner, 'peer')
    assert.equal(item.state, S.COMPLETED)
    assert.equal(item.message, 'Completed')
    assert.equal(item.prompt, 'observe-me')
    assert.deepEqual(item.caller, { nodeId: 'peer', alias: 'peer-node', agentId: null })
    assert.equal(item.model, null)
    const missing = await rpc(n, null, 'mesh.node.observe', { section: 'task', taskId: 'no-such-task' })
    assert.equal(missing.data.error.code, -32001)
    const detail = await rpc(n, null, 'mesh.node.observe', { section: 'task', taskId: task.id })
    assert.equal(detail.data.result.kind, 'received')
    assert.equal(detail.data.result.task.status.state, S.COMPLETED)
    assert.ok(detail.data.result.task.artifacts.length >= 1)
    const events = await rpc(n, null, 'mesh.node.observe', { section: 'events', taskId: task.id })
    assert.ok(events.data.result.events.length >= 1)
    assert.ok(events.data.result.nextCursor >= 1)
    const replay = await rpc(n, null, 'mesh.node.observe', { section: 'events', taskId: task.id, cursor: events.data.result.nextCursor })
    assert.equal(replay.data.result.events.length, 0)
    n.store.audit('skill_audit', 'node-test:skl_audit-topic', 'create', { title: '第一版' })
    n.store.audit('skill_audit', 'node-test:skl_audit-topic', 'overwrite', { title: '第二版' })
    const audit = await rpc(n, null, 'mesh.node.observe', { section: 'audit', domain: 'skill' })
    const rows = audit.data.result.items.filter((r) => r.ref.includes('audit-topic'))
    assert.ok(rows.length >= 2)
    assert.ok(rows[0].seq > rows[1].seq)
    const older = await rpc(n, null, 'mesh.node.observe', { section: 'audit', domain: 'skill', before: rows[0].seq })
    assert.ok(older.data.result.items.every((r) => r.seq < rows[0].seq))
    assert.equal((await rpc(n, null, 'mesh.node.observe', { section: 'audit', domain: 'other' })).data.error.code, -32602)
  })

  test('console.query fans out across granted peers with isolated failures', async (t) => {
    const a = await node(t, { config: { nodeId: 'node-a', alias: 'a' } })
    const b = await node(t, { config: { nodeId: 'node-b', alias: 'b' } })
    link(a, 'b', b)

    const sent = await taskCommand(a, operator, 'task.send', { to: 'b/one', text: '跨节点观察' })
    assert.equal(sent.disposition, 'completed')
    const delegated = await a.host.command(operator, 'console.query', { mesh: 'local', section: 'tasks', kind: 'delegated' })
    assert.ok(
      delegated.meshes[0].result.items.some((i) => i.delegationRef === sent.delegationRef && i.target?.nodeId === 'node-b' && i.taskState === S.COMPLETED),
    )
    const detail = await a.host.command(operator, 'console.query', { mesh: 'local', section: 'task', ref: sent.delegationRef })
    assert.equal(detail.meshes[0].result.kind, 'delegated')
    assert.equal(detail.meshes[0].result.disposition, 'completed')
    const events = await a.host.command(operator, 'console.query', { mesh: 'local', section: 'events', ref: sent.delegationRef })
    assert.ok(events.meshes[0].result.events.length >= 1)
    const all = await a.host.command(operator, 'console.query', { mesh: 'all', section: 'info' })
    assert.equal(all.meshes.length, 2)
    const byId = Object.fromEntries(all.meshes.map((m) => [m.nodeId, m]))
    assert.equal(byId['node-a'].ok, true)
    assert.equal(byId['node-b'].ok, true)
    assert.equal(byId['node-b'].result.nodeId, 'node-b')
    assert.ok(byId['node-b'].result.agents.length >= 1)
    const remoteTasks = await a.host.command(operator, 'console.query', { mesh: 'node-b', section: 'tasks', kind: 'received' })
    assert.ok(remoteTasks.meshes[0].result.items.some((i) => i.agent === 'one'))
    a.config.peers['node-dead'] = { alias: 'dead', baseUrl: 'http://127.0.0.1:9', token: TOKEN, timeoutMs: 200 }
    const flaky = await a.host.command(operator, 'console.query', { mesh: 'all', section: 'info' })
    assert.equal(flaky.meshes.length, 3)
    assert.equal(flaky.meshes.find((m) => m.nodeId === 'node-dead').ok, false)
    assert.equal(flaky.meshes.filter((m) => m.ok).length, 2)
    await assert.rejects(a.host.command(operator, 'console.query', { mesh: 'ghost', section: 'info' }), { code: -32004 })
    await assert.rejects(a.host.command(operator, 'console.query', { mesh: 'all', section: 'task', taskId: 'x' }), /Select one mesh/)
  })

  test('host IPC console.query is sessionless and restricted to the connector agent', async (t) => {
    const n = await node(t)
    const peer = await connect(n.socket, { role: 'host', id: 'one', token: TOKEN })
    t.after(() => peer.close())
    const before = n.store.all('bindings').length
    const args = { mesh: 'local', section: 'info' }
    for (const session of [{}, { executionId: 'ignored' }]) {
      const result = await peer.request('host.command', { agentId: 'one', method: 'console.query', args, ...session })
      assert.equal(result.meshes[0].result.nodeId, n.config.nodeId)
      assert.equal(n.store.all('bindings').length, before)
    }
    await assert.rejects(peer.request('host.command', { agentId: 'two', method: 'console.query', args }), { code: -32004 })
    await assert.rejects(peer.request('host.command', { agentId: 'one', method: 'channel.list' }), { code: -32004 })
  })

  test('console.query serves skills and skill audit for the local node', async (t) => {
    const n = await node(t)
    await n.host.command(operator, 'skill.update', { name: 'probe-skill', text: '# Probe\n技能说明' })
    const skills = await n.host.command(operator, 'console.query', { mesh: 'local', section: 'skills' })
    const listed = skills.meshes[0].result.items.find((i) => i.name === 'probe-skill')
    assert.ok(listed)
    const skill = await n.host.command(operator, 'console.query', { mesh: 'local', section: 'skills', name: 'probe-skill' })
    assert.match(skill.meshes[0].result.skillMd, /# Probe/)
    const auditRes = await n.host.command(operator, 'console.query', { mesh: 'local', section: 'audit', domain: 'skill' })
    assert.ok(auditRes.meshes[0].result.items.some((i) => i.ref === listed.ref && i.op === 'create'))
  })

  test('web console serves assets and proxies queries with hardened boundaries', async (t) => {
    const n = await node(t)
    const web = await new WebConsole({ config: n.config, port: 0, socket: n.socket }).start()
    t.after(() => web.close())
    await until(async () => (await (await fetch(web.url + 'healthz')).json()).daemon === true)
    const home = await fetch(web.url)
    assert.equal(home.status, 200)
    assert.match(home.headers.get('content-type'), /text\/html/)
    assert.match(await home.text(), /Agent Mesh/)
    assert.equal((await (await fetch(web.url + 'healthz')).json()).ok, true)
    const query = await post(web.url + 'api/query', { mesh: 'local', section: 'info' })
    assert.equal(query.status, 200)
    const info = await query.json()
    assert.equal(info.meshes[0].ok, true)
    assert.equal(info.meshes[0].result.nodeId, 'node-test')
    const requestBody = JSON.stringify({ mesh: 'local', section: 'info' })
    const plain = await raw(web.url, { method: 'POST', path: '/api/query', headers: { 'content-type': 'text/plain' }, body: requestBody })
    assert.equal(plain.status, 415)
    assert.deepEqual(await raw(web.url, { method: 'POST', path: '/api/query', headers: { 'content-type': 'application/json' }, body: 'not JSON' }), {
      status: 400,
      body: JSON.stringify({ error: 'Invalid JSON body' }),
    })
    const jsonName = `fixture-${randomUUID()}.json`
    const jsonPath = join(WEB_DIST, jsonName)
    writeFileSync(jsonPath, '{}', { flag: 'wx' })
    t.after(() => unlinkSync(jsonPath))
    assert.deepEqual(await raw(web.url, { path: `/${jsonName}` }), { status: 200, body: '{}' })
    const sameOrigin = await post(web.url + 'api/query', { mesh: 'local', section: 'info' }, { origin: web.url.slice(0, -1) })
    assert.equal(sameOrigin.status, 200)
    const evilOrigin = await post(web.url + 'api/query', { mesh: 'local', section: 'info' }, { origin: 'https://evil.example' })
    assert.equal(evilOrigin.status, 403)
    const evilHost = await raw(web.url, { path: '/healthz', headers: { host: 'evil.example' } })
    assert.equal(evilHost.status, 403)
    const missing = await post(web.url + 'api/query', { section: 'info' })
    assert.equal(missing.status, 400)
    const notFound = await post(web.url + 'api/query', { mesh: 'local', section: 'task', taskId: 'no-such-task' })
    assert.equal(notFound.status, 200)
    assert.equal((await notFound.json()).meshes[0].ok, false)
    assert.equal((await fetch(web.url + '../package.json')).status, 404)
    assert.equal((await raw(web.url, { path: '/..%2f..%2fpackage.json' })).status, 404)
    assert.equal((await raw(web.url, { method: 'DELETE', path: '/api/query' })).status, 404)
  })

  test('查询结果带内容指纹：没变时只回标记，大的结果在源站压缩', async (t) => {
    const n = await node(t)
    const web = await new WebConsole({ config: n.config, port: 0, socket: n.socket }).start()
    t.after(() => web.close())
    await until(async () => (await (await fetch(web.url + 'healthz')).json()).daemon === true)
    const ask = (headers) => post(`${web.url}api/query`, { mesh: 'local', section: 'tasks', kind: 'received' }, headers)
    const first = await ask()
    const tag = first.headers.get('x-result')
    const { meshes } = await first.json()
    assert.equal(meshes[0].ok, true)
    assert.ok(tag)
    assert.deepEqual(await (await ask({ 'x-known-result': tag })).json(), { unchanged: true })

    for (let i = 0; i < 12; i++) await rpc(n, 'one', 'SendMessage', request(`任务 ${i}：${'说明'.repeat(40)}`))
    const zipped = await ask({ 'x-known-result': tag })
    assert.notEqual(zipped.headers.get('x-result'), tag)
    assert.equal(zipped.headers.get('content-encoding'), 'gzip')
    assert.equal((await zipped.json()).meshes[0].result.total, 12)
    const plain = await ask({ 'accept-encoding': 'identity' })
    assert.equal(plain.headers.get('content-encoding'), null)
    assert.equal(plain.headers.get('x-result'), zipped.headers.get('x-result'))
  })

  test('observe tasks (received & delegated) supplemental fields', async (t) => {
    const n = await node(t)

    // 1. received 项携带完整 metadata.mesh.source、selectedModel 与长 prompt
    const longPrompt = '测试长提示词内容：'.padEnd(250, 'A')
    const taskVal = {
      id: 'task-batch2-recv',
      contextId: 'ctx-1',
      status: { state: S.WORKING, timestamp: new Date().toISOString() },
      history: [{ messageId: 'm-u1', role: 'ROLE_USER', parts: [{ text: longPrompt }] }],
      metadata: {
        mesh: {
          source: { agentId: 'caller-worker', alias: 'worker-node', nodeId: 'node-alpha' },
          selectedModel: { id: 'test-model-pro' },
        },
      },
    }
    n.store.createTask({ agent: 'one', owner: 'peer', binding: 'b-1', task: taskVal })

    const receivedRes = await rpc(n, null, 'mesh.node.observe', { section: 'tasks', kind: 'received' })
    const recvItem = receivedRes.data.result.items.find((i) => i.id === 'task-batch2-recv')
    assert.ok(recvItem)
    assert.equal(recvItem.prompt.length, 200)
    assert.equal(recvItem.prompt, longPrompt.slice(0, 200))
    assert.deepEqual(recvItem.caller, { agentId: 'caller-worker', alias: 'worker-node', nodeId: 'node-alpha' })
    assert.equal(recvItem.model, 'test-model-pro')

    // 2. delegated 项完整字段：taskId、remoteContextId、parentTaskId、model、createdAt、prompt
    const longDelPrompt = '委派任务长描述：'.padEnd(250, 'B')
    const delRecord = {
      id: 'del-batch2-test',
      target: { nodeId: 'node-remote', agentId: 'two' },
      source: { agentId: 'one', nodeId: 'node-test' },
      conversation: 'conv-b2',
      phase: 'working',
      remoteTaskId: 'remote-t-99',
      remoteContextId: 'remote-ctx-88',
      parentTaskId: 'parent-t-77',
      model: { id: 'model-remote-flash' },
      created: 1700000000000,
      task: {
        id: 'remote-t-99',
        status: { state: S.WORKING, timestamp: new Date(1700000010000).toISOString() },
        history: [{ messageId: 'm-du1', role: 'ROLE_USER', parts: [{ text: longDelPrompt }] }],
      },
    }
    n.store.put('delegations', 'del-batch2-test', delRecord)

    const delegatedRes = await rpc(n, null, 'mesh.node.observe', { section: 'tasks', kind: 'delegated' })
    const delItem = delegatedRes.data.result.items.find((i) => i.delegationRef === 'delegation:del-batch2-test')
    assert.ok(delItem)
    assert.equal(delItem.taskId, 'remote-t-99')
    assert.equal(delItem.remoteContextId, 'remote-ctx-88')
    assert.equal(delItem.parentTaskId, 'parent-t-77')
    assert.equal(delItem.model, 'model-remote-flash')
    assert.equal(delItem.createdAt, new Date(1700000000000).toISOString())
    assert.equal(delItem.prompt.length, 200)
    assert.equal(delItem.prompt, longDelPrompt.slice(0, 200))

    // 3. 缺失数据一律回退 null，不得为 undefined，不抛错
    const bareTaskVal = { id: 'task-bare', contextId: 'ctx-bare', status: { state: S.SUBMITTED, timestamp: new Date().toISOString() } }
    n.store.createTask({ agent: 'one', owner: 'peer', binding: 'b-bare', task: bareTaskVal })
    const bareRecvRes = await rpc(n, null, 'mesh.node.observe', { section: 'tasks', kind: 'received' })
    const bareRecv = bareRecvRes.data.result.items.find((i) => i.id === 'task-bare')
    assert.ok(bareRecv)
    assert.equal(bareRecv.prompt, null)
    assert.equal(bareRecv.caller, null)
    assert.equal(bareRecv.model, null)

    const bareDel = { id: 'del-bare', target: { nodeId: 'n-x', agentId: 'a-x' } }
    n.store.put('delegations', 'del-bare', bareDel)
    const bareDelRes = await rpc(n, null, 'mesh.node.observe', { section: 'tasks', kind: 'delegated' })
    const bareItem = bareDelRes.data.result.items.find((i) => i.delegationRef === 'delegation:del-bare')
    assert.ok(bareItem)
    assert.equal(bareItem.taskId, null)
    assert.equal(bareItem.remoteContextId, null)
    assert.equal(bareItem.parentTaskId, null)
    assert.equal(bareItem.model, null)
    assert.equal(bareItem.createdAt, null)
    assert.equal(bareItem.prompt, null)
  })

  // Synthetic timeout endpoint; the info/observe envelopes come from real MeshNode services.
  test('console.query isolates an unreachable node for info and channels', async (t) => {
    const { createServer } = await import('node:http')
    const stalled = createServer(() => {})
    await new Promise((resolve) => stalled.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      stalled.closeAllConnections()
      return new Promise((resolve) => stalled.close(resolve))
    })
    const a = await node(t, { config: { nodeId: 'node-a', alias: 'a' } })
    const b = await node(t, { config: { nodeId: 'node-b', alias: 'b' } })
    link(a, 'b', b)

    const deadUrl = `http://127.0.0.1:${stalled.address().port}`
    for (const n of [a, b]) {
      n.config.peers['node-dead'] = { alias: 'dead', baseUrl: `${deadUrl}`, token: TOKEN, timeoutMs: 100 }
    }
    for (const section of ['info', 'channels']) {
      const all = await a.host.command(operator, 'console.query', { mesh: 'all', section })
      const byId = Object.fromEntries(all.meshes.map((m) => [m.nodeId, m]))
      assert.equal(byId['node-a'].ok, true, JSON.stringify(all))
      assert.equal(byId['node-b'].ok, true, JSON.stringify(all))
      assert.equal(byId['node-dead'].ok, false)
      assert.match(byId['node-dead'].error, /unreachable \(timeout\)/)
      if (section === 'info') {
        assert.equal(byId['node-a'].local, true)
        assert.deepEqual(byId['node-a'].result.counts, { active: 0 })
        assert.deepEqual(byId['node-b'].result.counts, { active: 0 })
        const mixed = all.meshes.map((m) => (m.nodeId === 'node-b' ? { ...m, result: { ...m.result, version: '3.11.6' } } : m))
        assert.deepEqual(
          mixed.filter((m) => isBehind(m, mixed)).map((m) => m.nodeId),
          ['node-b'],
        )
      }
    }
  })

  test('local info makes no outbound RPC even with a shared skill peer configured', async (t) => {
    const n = await node(t)
    n.config.peers['skill-hub'] = { alias: 'hub', baseUrl: 'http://127.0.0.1:9', token: TOKEN, timeoutMs: 100 }
    n.config.topology = { role: 'secondary', primary: 'skill-hub' }
    // 这个用例只测查询边界，知识库的后台巡检各自有测试。
    t.mock.method(n.ctx.meshSkills, 'tick', async () => {})
    t.mock.method(n.ctx.meshMcps, 'tick', async () => {})
    const outbound = t.mock.method(n.host.peer, 'rpc', async () => {
      throw new Error('Unexpected outbound RPC')
    })
    const info = (await n.host.command(operator, 'console.query', { mesh: 'local', section: 'info' })).meshes[0]
    assert.equal(info.ok, true)
    assert.equal(info.result.nodeId, n.config.nodeId)
    assert.ok(info.result.version)
    assert.ok(info.result.agents.length > 0)
    assert.deepEqual(info.result.counts, { active: 0 })
    const remoteInfo = await rpc(n, null, 'mesh.node.observe', { section: 'info' })
    assert.deepEqual(remoteInfo.data.result.counts, { active: 0 })
    assert.deepEqual(
      outbound.mock.calls.map((c) => c.arguments[1]),
      [],
    )
  })

  test('web console MCP login: same-origin page only, forwards just name and complete to mcp.login', async (t) => {
    const n = await node(t)
    const web = await new WebConsole({ config: n.config, port: 0, socket: n.socket }).start()
    t.after(() => web.close())
    await until(async () => (await (await fetch(web.url + 'healthz')).json()).daemon === true)
    const origin = web.url.slice(0, -1)
    const good = { origin, 'x-agent-mesh-console': 'login', 'sec-fetch-site': 'same-origin' }
    const body = JSON.stringify({ name: 'nothing' })
    const attempt = (headers) => raw(web.url, { method: 'POST', path: '/api/mcp-login', headers: { 'content-type': 'application/json', ...headers }, body })
    // 缺 Origin、缺自定义头、跨站、外站 Origin、错误 Host 都拒绝，且不会触达守护。
    assert.equal((await attempt({ 'x-agent-mesh-console': 'login' })).status, 403)
    assert.equal((await attempt({ origin })).status, 403)
    assert.equal((await attempt({ ...good, 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await attempt({ ...good, origin: 'https://evil.example' })).status, 403)
    assert.equal((await attempt({ ...good, host: 'evil.example' })).status, 403)
    assert.equal((await raw(web.url, { method: 'POST', path: '/api/mcp-login', headers: { ...good, 'content-type': 'text/plain' }, body })).status, 415)
    // 合格请求以 operator 身份调用 mcp.login，守护的错误原话带回。
    const forwarded = await attempt(good)
    assert.equal(forwarded.status, 400)
    assert.match(JSON.parse(forwarded.body).error, /MCP not found/)
    const invalid = await raw(web.url, {
      method: 'POST',
      path: '/api/mcp-login',
      headers: { 'content-type': 'application/json', ...good },
      body: JSON.stringify({ complete: 'x' }),
    })
    assert.equal(invalid.status, 400)
    assert.match(JSON.parse(invalid.body).error, /name is required/)
  })

  test('web console close() resolves within 3s even with open keep-alive and SSE transcript streams', async (t) => {
    const n = await node(t)
    const sent = await rpc(n, 'one', 'SendMessage', request('sse-close-test'))
    const taskId = sent.data.result.task.id
    const web = await new WebConsole({ config: n.config, port: 0, socket: n.socket }).start()
    await until(async () => (await (await fetch(web.url + 'healthz')).json()).daemon === true)

    const target = new URL(web.url)
    // 1. 保持一条 HTTP keep-alive 连接不断开
    const keepAliveAgent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 60000 })
    t.after(() => keepAliveAgent.destroy())
    await new Promise((resolve, reject) => {
      const req = httpRequest({ host: target.hostname, port: target.port, path: '/healthz', agent: keepAliveAgent }, (res) => {
        res.resume()
        res.once('end', resolve)
      })
      req.once('error', reject)
      req.end()
    })

    // 2. 保持一条 SSE 转录长连接不断开（收到 :ok 后保持读取，不主动断开）
    let sseEnded = false
    const sseEndPromise = new Promise((resolve) => {
      const req = httpRequest(
        {
          host: target.hostname,
          port: target.port,
          path: `/api/transcript?mesh=local&taskId=${encodeURIComponent(taskId)}`,
          headers: { connection: 'keep-alive' },
        },
        (res) => {
          assert.equal(res.statusCode, 200)
          res.on('data', () => {})
          res.once('end', () => {
            sseEnded = true
            resolve()
          })
          res.once('close', resolve)
        },
      )
      req.on('error', () => resolve())
      req.end()
    })
    await until(() => web.sseStreams.size === 1)

    const startedAt = Date.now()
    await web.close()
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 3000, `WebConsole.close() took ${elapsed}ms, expected < 3000ms`)
    await sseEndPromise
    assert.equal(sseEnded, true)
  })

  test('web console close() bounds hung voice teardown within 3s', async (t) => {
    const n = await node(t)
    const web = await new WebConsole({ config: n.config, port: 0, socket: n.socket }).start()
    await until(async () => (await (await fetch(web.url + 'healthz')).json()).daemon === true)

    let voiceDisposed = false
    web.voice = {
      ...web.voice,
      dispose() {
        voiceDisposed = true
        return new Promise(() => {})
      },
    }

    const startedAt = Date.now()
    await web.close()
    const elapsed = Date.now() - startedAt
    assert.equal(voiceDisposed, true)
    assert.ok(elapsed < 3000, `WebConsole.close() with hung stubs took ${elapsed}ms, expected < 3000ms`)
  })

  test('cli waitForShutdown: start disables forced-exit fallback while web keeps 5s fallback', () => {
    const cliSource = readFileSync(new URL('../apps/cli/src/local.ts', import.meta.url), 'utf8')
    for (const code of [
      'const WEB_SHUTDOWN_MS = 5000',
      'timeoutMs: number | null = null',
      "waitForShutdown('start', () => node.close())",
      "waitForShutdown('web', () => observer.close(), WEB_SHUTDOWN_MS)",
    ])
      assert.ok(hasCode(cliSource, code), code)

    const cliUrl = new URL('../apps/cli/lib/local.js', import.meta.url).href

    // start 路径（timeoutMs = null）：防重复信号、等待 close() 完成、捕获异常且不触发 process.exit。
    const noFallbackOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { waitForShutdown } from ${JSON.stringify(cliUrl)};
      let calls = 0;
      let exitCalled = false;
      let stderrText = '';
      const origExit = process.exit;
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
      process.exit = () => { exitCalled = true; };
      const done = waitForShutdown('start', async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 40));
        throw new Error('synthetic close failure');
      }, null);
      process.emit('SIGTERM');
      process.emit('SIGINT');
      await done;
      process.exit = origExit;
      process.stderr.write = origWrite;
      console.log(JSON.stringify({ calls, exitCalled, loggedError: /shutdown error: synthetic close failure/.test(stderrText) }));
      `,
      ],
      { encoding: 'utf8' },
    )
    assert.deepEqual(JSON.parse(noFallbackOut.trim()), { calls: 1, exitCalled: false, loggedError: true })

    // web 路径（timeoutMs > 0）：存在悬挂句柄且 close() 卡住时触发兜底 process.exit(0) 并记 stderr。
    const withFallbackOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { waitForShutdown } from ${JSON.stringify(cliUrl)};
      let exitCode = null;
      let stderrText = '';
      const gate = Promise.withResolvers();
      const hungHandle = setTimeout(() => {}, 5000);
      const origExit = process.exit;
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
      process.exit = (code) => { exitCode = code; clearTimeout(hungHandle); gate.resolve(); };
      const done = waitForShutdown('web', () => gate.promise, 30);
      process.emit('SIGTERM');
      await done;
      process.exit = origExit;
      process.stderr.write = origWrite;
      console.log(JSON.stringify({ exitCode, timedOut: /shutdown timed out after 30ms; forcing exit/.test(stderrText) }));
      `,
      ],
      { encoding: 'utf8' },
    )
    assert.deepEqual(JSON.parse(withFallbackOut.trim()), { exitCode: 0, timedOut: true })
  })
}

// ===== web-overview =====
{
  // 真实形状的合成数据：info 和 channels 段的响应。

  const today = (h) => new Date(2026, 10, 6, h).toISOString()
  const hour = 3600e3

  const infoMesh = (mid, alias, { local = false, version = '3.12.0', agents = [], counts = {} } = {}) => ({
    ok: true,
    nodeId: mid,
    alias,
    local,
    result: {
      nodeId: mid,
      alias,
      version,
      agents: agents.map((id) => ({
        agentId: `${alias}/${id}`,
        nodeId: mid,
        agentRef: { nodeId: mid, agentId: id },
        mesh: { nodeId: mid, alias, version },
        plugin: id,
        online: true,
        status: 'ready',
        basis: 'executable',
        checkedAt: today(8),
      })),
      counts: { active: 0, ...counts },
    },
  })

  const subQuota = (windows, extra = {}) => ({
    status: 'healthy',
    allowance: { type: 'subscription', windows },
    updatedAt: Date.parse(today(11)),
    ...extra,
  })
  const win = (window, remainingPercent, resetAt, category) => ({ window, category, remainingPercent, resetAt })

  // ── 阈值与窗口 ──

  test('quotaLevel 边界：29% warn / 10% warn / 9% bad / 30% ok', () => {
    assert.equal(QUOTA_REMAINING_WARN, 30)
    assert.equal(QUOTA_REMAINING_BAD, 10)
    assert.equal(quotaLevel(29), 'warn')
    assert.equal(quotaLevel(10), 'warn')
    assert.equal(quotaLevel(9), 'bad')
    assert.equal(quotaLevel(30), 'ok')
    assert.equal(quotaLevel(100), 'ok')
    assert.equal(quotaLevel(undefined), 'ok')
  })

  // ── 行合并与 caller ──

  test('行合并：quotas 里但不在 info.agents 里的 agent 记 caller，caller 不计入可用 Agent', () => {
    const m = infoMesh('cloud-primary', 'cloud', { local: true, agents: ['alpha', 'echo'] })
    const quotas = {
      'cloud/alpha': subQuota([win('weekly', 24, Date.parse(today(20)), 'Gemini')]),
      'cloud/echo': { status: 'unsupported', reason: '该宿主无额度概念', allowance: null, updatedAt: Date.parse(today(11)) },
      'cloud/claude': subQuota([win('weekly', 41, Date.parse(today(20)))]),
    }
    m.result.callers = [
      { agentRef: { agentId: 'claude' }, plugin: 'caller', connector: 'claude-code' },
      { agentRef: { agentId: 'mcp' }, plugin: 'caller', connector: 'agent-mesh-mcp' }, // 只是一条渠道，不列
    ]
    const rows = mergeAgentRows(m, m.result, quotas)
    assert.deepEqual(
      rows.map((r) => r.agent),
      ['alpha', 'echo', 'claude'],
    )
    const claude = rows.find((r) => r.agent === 'claude')
    assert.equal(claude.caller, true)
    assert.equal(claude.infoAgent, null)
    assert.equal(rows.filter((r) => !r.caller).length, 2)
  })

  test('windowLabel 统一映射：5h/1d/weekly/monthly 中文化，未知值原样；windowText 不混拼', () => {
    assert.equal(windowLabel('5h'), '5 小时')
    assert.equal(windowLabel('1d'), '日')
    assert.equal(windowLabel('weekly'), '周')
    assert.equal(windowLabel('monthly'), '月')
    assert.equal(windowLabel('quarterly'), 'quarterly')
    assert.equal(windowLabel(null), '—')
    assert.equal(windowText({ window: 'weekly', category: 'Gemini Models' }), 'Gemini Models · 周窗口')
    assert.equal(windowText({ window: '5h' }), '5 小时窗口')
    assert.equal(windowText({ window: 'quarterly', category: 'X' }), 'X · quarterly')
    // windowName 只取窗口名（抽屉窗口行不带分类前缀；分类由分组标题承担）
    assert.equal(windowName({ window: 'weekly', category: 'Gemini Models' }), '周窗口')
    assert.equal(windowName({ window: '5h', category: 'ChatGPT plus' }), '5 小时窗口')
    assert.equal(windowName({ window: 'quarterly', category: 'X' }), 'quarterly')
  })

  test('节点断线时，它的 Agent 不再写可用', () => {
    const m = infoMesh('mac-primary', 'mac', { agents: ['codex'] })
    const statusIn = (sync) => mergeAgentRows({ ...m, sync }, m.result, null).map((r) => r.infoAgent.status)
    assert.deepEqual(statusIn({ online: true }), ['ready'])
    assert.deepEqual(statusIn({ online: false, at: today(9) }), ['offline'])
    assert.equal(m.result.agents[0].status, 'ready', '原来的数据不动')
  })

  // ── 节点名旁边的一句话 ──

  test('一个节点的一段数据：还没回来、没读到、读到了分得开', () => {
    const [asking, asked] = [{ settled: false }, { settled: true }]
    assert.equal(sectionState(asking, undefined), 'pending')
    assert.equal(sectionState(asking, { ok: true }), 'ready')
    assert.equal(sectionState(asking, { ok: false }), 'failed')
    assert.equal(sectionState(asked, undefined), 'failed')
  })

  test('节点断线写数据截至几点，概况和额度只说一次；只有额度没读到也说一声', () => {
    const info = infoMesh('mac-primary', 'mac', { agents: ['codex'] })
    const chan = { ok: true, nodeId: 'mac-primary', alias: 'mac', result: { quotas: {} } }
    assert.equal(nodeTrouble({ info, chan }), null)
    assert.equal(nodeTrouble({ info }), null, '额度还没到，先不说')

    const sync = { online: false, at: today(9) }
    const offline = { label: `离线 · 数据截至 ${fmtTime(today(9))}`, title: '' }
    assert.deepEqual(nodeTrouble({ info: { ...info, sync }, chan: { ...chan, sync } }), offline)
    assert.deepEqual(nodeTrouble({ info: { ...info, sync } }), offline)

    const failed = { ok: false, nodeId: 'mac-primary', alias: 'mac', error: 'Peer mac is unreachable' }
    assert.deepEqual(nodeTrouble({ info, chan: failed }), { label: '额度读取失败', title: 'Peer mac is unreachable' })
    assert.equal(nodeTrouble({ info: failed, chan: failed }), null, '概况读不到时那一组里已经是报错')
  })

  // ── 节点卡额度区与行排序 ──

  test('nodeAuthorizations formats local dates and minute titles at the warning and expiry boundaries', () => {
    const now = new Date(2026, 10, 30, 12)
    const auth = (id, status, date) => ({ id, name: 'T3 授权', status, expiresAt: date instanceof Date ? date.toISOString() : (date ?? null) })
    const at = (ms) => new Date(now.getTime() + ms)
    const result = {
      authorizations: [
        auth('ok', 'ok', new Date(2026, 11, 29, 12, 4)),
        auth('cross-year', 'ok', new Date(2027, 0, 2, 12)),
        auth('exact-warning', 'ok', at(AUTH_EXPIRING_SOON_MS)),
        auth('outside-warning', 'ok', at(AUTH_EXPIRING_SOON_MS + 1)),
        auth('hours', 'ok', at(3.5 * hour)),
        auth('minutes', 'ok', at(hour / 2)),
        auth('one-day', 'ok', at(24 * hour)),
        auth('stale-ok', 'ok', at(0)),
        auth('expired', 'expired', at(-3 * hour)),
        auth('missing', 'missing'),
        auth('invalid', 'invalid'),
        auth('invalid-date', 'ok', 'not a date'),
        auth('earlier-in-day', 'ok', new Date(2026, 11, 6, 1)),
      ],
    }
    const rows = nodeAuthorizations(result, now)
    assert.deepEqual(
      rows.map((row) => [row.id, row.level, row.text]),
      [
        ['ok', 'ok', 'T3 授权至 12-29（剩 29 天）'],
        ['cross-year', 'ok', 'T3 授权至 2027-01-02（剩 33 天）'],
        ['exact-warning', 'warn', 'T3 授权至 12-07（剩 7 天）'],
        ['outside-warning', 'ok', 'T3 授权至 12-07（剩 7 天）'],
        ['hours', 'warn', 'T3 授权至 11-30（剩 3 小时）'],
        ['minutes', 'warn', 'T3 授权至 11-30（不足 1 小时）'],
        ['one-day', 'warn', 'T3 授权至 12-01（剩 1 天）'],
        ['stale-ok', 'bad', 'T3 授权已过期'],
        ['expired', 'bad', 'T3 授权已过期'],
        ['missing', 'bad', 'T3 授权未配置'],
        ['invalid', 'bad', 'T3 授权异常'],
        ['invalid-date', 'bad', 'T3 授权异常'],
        ['earlier-in-day', 'warn', 'T3 授权至 12-06（剩 6 天）'],
      ],
    )
    assert.equal(rows[0].title, 'T3 授权到期时间 2026-12-29 12:04:00')
    assert.equal(rows[7].status, 'expired')
    assert.equal(rows[8].title, 'T3 授权到期时间 2026-11-30 09:00:00')
    assert.deepEqual(nodeAuthorizations({ version: '5.4.1' }, now), [])
  })
}

// ===== web-progressive-meshes =====
{
  const local = { local: true, nodeId: 'home' },
    peer = { nodeId: 'peer' },
    slow = { nodeId: 'slow' }
  test('progressive results retain discovery order and omit pending nodes', () => {
    const nodes = orderedNodes([peer, local, slow])
    assert.deepEqual(nodes, [local, peer, slow])
    let meshes = mergeNodeResult(nodes, [], peer, { ok: true, result: { value: 2 } })
    assert.deepEqual(meshes, [{ ...peer, ok: true, result: { value: 2 } }])
    meshes = mergeNodeResult(nodes, meshes, slow, { ok: false, error: 'timeout' })
    meshes = mergeNodeResult(nodes, meshes, local, { ok: true, result: { value: 1 } })
    assert.deepEqual(
      meshes.map((m) => m.nodeId),
      ['home', 'peer', 'slow'],
    )
    assert.deepEqual(
      meshes.map((m) => m.ok),
      [true, true, false],
    )
  })
  test('silent refresh replaces only the returned node without mutating previous data', () => {
    const nodes = [local, peer]
    const previous = [
      { ...local, ok: true, result: 1 },
      { ...peer, ok: true, result: 2 },
    ]
    const next = mergeNodeResult(nodes, previous, peer, { ok: true, result: 3 })
    assert.equal(next[0], previous[0])
    assert.equal(next[1].result, 3)
    assert.equal(previous[1].result, 2)
  })
  test('cache put records merged all snapshot and uses normal failure accounting and coalescing', async () => {
    let now = 10
    const cache = createRequestCache({ now: () => now })
    const data = [
      { ...local, ok: true },
      { ...peer, ok: false },
    ]
    cache.put('all', data)
    assert.equal(cache.peek('all'), data)
    assert.deepEqual(cache.status('all').nodeFailures, { home: 0, peer: 1 })
    assert.equal(
      await cache.request('all', () => {
        throw Error('must coalesce')
      }),
      data,
    )
    now += 1001
    await cache.request('all', () => data)
    assert.equal(cache.status('all').nodeFailures.peer, 2)
    cache.put('all', [{ ...peer, ok: true }])
    assert.equal(cache.status('all').nodeFailures.peer, 0)
  })

  test('all callers share one fanout, late subscribers receive progress immediately, and a failed node settles alone', async () => {
    const { api } = await import('../apps/web/src/lib/api.js')
    const { requestCache, requestKey } = await import('../apps/web/src/lib/request-cache.js')
    requestCache.put(requestKey('info'), [peer, local, slow])
    const original = globalThis.fetch
    const calls = [],
      replies = new Map()
    let started
    const ready = new Promise((resolve) => {
      started = resolve
    })
    globalThis.fetch = (_url, options) => {
      const body = JSON.parse(options.body)
      calls.push(body)
      return new Promise((resolve, reject) => {
        replies.set(body.mesh, { resolve, reject })
        if (replies.size === 3) started()
      })
    }
    const key = requestKey('channels', { test: 'shared' })
    const partials = []
    let notify
    const firstPartial = new Promise((resolve) => {
      notify = resolve
    })
    const unsubscribe = requestCache.subscribe(key, (p) => {
      partials.push(p)
      notify()
    })
    let unsubscribeLate = () => {}
    try {
      const first = api('channels', { test: 'shared' })
      const second = api('channels', { test: 'shared' })
      assert.equal(first, second)
      await ready
      assert.deepEqual(
        calls.map((c) => c.mesh),
        ['local', 'peer', 'slow'],
      )
      replies.get('peer').resolve({ ok: true, json: async () => ({ meshes: [{ ...peer, ok: true, result: { value: 2 } }] }) })
      await firstPartial
      assert.deepEqual(
        partials[0].map((m) => m.nodeId),
        ['peer'],
      )
      let late
      unsubscribeLate = requestCache.subscribe(key, (p) => {
        late = p
      })
      assert.equal(late, partials[0])
      assert.equal(requestCache.peek(key), undefined)
      replies.get('slow').reject(new TypeError('Failed to fetch'))
      replies.get('local').resolve({ ok: true, json: async () => ({ meshes: [{ ...local, ok: true, result: { value: 1 } }] }) })
      const result = await first
      assert.deepEqual(
        result.map((m) => m.nodeId),
        ['home', 'peer', 'slow'],
      )
      assert.deepEqual(
        result.map((m) => m.ok),
        [true, true, false],
      )
      assert.equal(result[2].error, '连不上控制台，请检查网络后重试')
      assert.equal(requestCache.peek(key), result)
      assert.equal(requestCache.status(key).nodeFailures.slow, 1)
      assert.equal(calls.length, 3)
      assert.equal(await second, result)
      assert.equal(await api('channels', { test: 'shared' }), result)
      assert.equal(calls.length, 3)
    } finally {
      unsubscribe()
      unsubscribeLate()
      globalThis.fetch = original
    }
  })

  test('progress subscription cleanup and a new request never replay a previous round partial', async () => {
    const cache = createRequestCache({ coalesceMs: 0 })
    let resolveFirst
    const pending = cache.request(
      'all',
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )
    await Promise.resolve()
    const seen = []
    const unsubscribe = cache.subscribe('all', (p) => seen.push(p))
    cache.progress('all', [local])
    unsubscribe()
    cache.progress('all', [peer])
    assert.deepEqual(seen, [[local]])
    resolveFirst([local, peer])
    await pending
    let calls = 0
    cache.subscribe('all', () => {
      calls++
    })
    assert.equal(calls, 0)
    const next = cache.request('all', () => [local])
    cache.subscribe('all', () => {
      calls++
    })
    assert.equal(calls, 0)
    await next
    assert.equal(calls, 0)
  })

  test('info discovery and unknown node lists retain the single all request', async () => {
    const { api } = await import('../apps/web/src/lib/api.js')
    const { requestCache, requestKey } = await import('../apps/web/src/lib/request-cache.js')
    const original = globalThis.fetch,
      calls = []
    globalThis.fetch = async (_url, options) => {
      calls.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ meshes: [] }) }
    }
    try {
      requestCache.put(requestKey('info'), [])
      await api('channels', { test: 'unknown' })
      await api('info', { test: 'discovery' })
      assert.deepEqual(
        calls.map(({ mesh, section }) => ({ mesh, section })),
        [
          { mesh: 'all', section: 'channels' },
          { mesh: 'all', section: 'info' },
        ],
      )
    } finally {
      globalThis.fetch = original
    }
  })
  test('shouldSubscribePartial：progressive:false 的合并视图不订阅 partial', async () => {
    const { shouldSubscribePartial } = await import('../apps/web/src/lib/progressive-meshes.js')
    assert.equal(shouldSubscribePartial('all'), true)
    assert.equal(shouldSubscribePartial('all', false), false)
    assert.equal(shouldSubscribePartial('laptop'), false)
  })
  test('Changes/Exec 以 progressive:false 取数', async () => {
    for (const f of ['Changes', 'Exec']) assert.ok(hasCode(webSource(`features/records/${f}.jsx`), 'progressive: false'), f)
  })
}

// ===== web-refresh =====
{
  test('request cache coalesces concurrency, serves old snapshots and replaces after refresh', async () => {
    let now = 0,
      calls = 0,
      resolve
    const cache = createRequestCache({ now: () => now })
    const key = requestKey('tasks', { kind: 'received', limit: 200 }, 'all')
    assert.equal(key, requestKey('tasks', { limit: 200, kind: 'received' }, 'all'))
    const initial = [{ ok: true, nodeId: 'one', result: { items: [1] } }]
    const fetcher = () => {
      calls++
      return new Promise((r) => {
        resolve = r
      })
    }
    const first = cache.request(key, fetcher),
      second = cache.request(key, fetcher)
    assert.equal(first, second)
    await Promise.resolve()
    resolve(initial)
    await first
    assert.equal(calls, 1)
    assert.equal(cache.peek(key), initial)
    await cache.request(key, fetcher)
    assert.equal(calls, 1)
    now = 5000
    const refresh = cache.request(key, fetcher)
    assert.equal(cache.peek(key), initial, 'cached data remains synchronously available during revalidation')
    await Promise.resolve()
    const updated = [{ ok: true, nodeId: 'one', result: { items: [2] } }]
    resolve(updated)
    await refresh
    assert.equal(cache.peek(key), updated)
    assert.equal(calls, 2)
    cache.invalidate()
    const resumed = cache.request(key, () => updated)
    await resumed
    assert.equal(cache.peek(key), updated)
  })

  test('failed refresh keeps old data, tracks consecutive failures and recovers', async () => {
    let now = 0
    const cache = createRequestCache({ now: () => now })
    const key = 'info'
    const data = [{ ok: true, nodeId: 'one' }]
    await cache.request(key, () => data)
    now = 5000
    for (let n = 1; n <= 2; n++) {
      await assert.rejects(
        cache.request(key, () => {
          throw new Error('offline')
        }),
      )
      assert.equal(cache.peek(key), data)
      assert.equal(cache.status(key).failures, n)
    }
    await cache.request(key, () => data)
    assert.equal(cache.status(key).failures, 0)
  })

  test('freshness ignores background timer throttling and honors failures, grace and server stale', () => {
    const info = { ok: true, result: { version: '3.12' } }
    assert.deepEqual(nodeFreshness({ info, now: 999999999 }), { tone: 'ok', reason: '' })
    assert.equal(nodeFreshness({ info, failures: 1 }).tone, 'ok')
    assert.equal(nodeFreshness({ info, failures: 2 }).tone, 'bad')
    const channels = { ok: true, result: { stale: true } }
    assert.equal(nodeFreshness({ info, channels }).tone, 'warn')
    assert.equal(nodeFreshness({ info, channels, resumedAt: 10000, now: 14999 }).tone, 'ok')
    assert.equal(nodeFreshness({ info, channels, resumedAt: 10000, now: 15000 }).tone, 'warn')
  })

  test('顶栏胶囊只有「实时 / 离线」两态，节拍与上次更新时间在说明里', () => {
    assert.equal(livePill(true), '实时')
    assert.equal(livePill(false), '离线')
    assert.equal(liveTip({ up: true, intervalMs: 30000, refreshedAt: null }), '每 30 秒自动刷新')
    assert.match(liveTip({ up: true, intervalMs: 30000, refreshedAt: Date.now() }), /^每 30 秒自动刷新 · 上次更新 \d{2}:\d{2}:\d{2}$/)
    assert.match(liveTip({ up: false, intervalMs: 30000, refreshedAt: Date.UTC(2026, 10, 22, 3, 4, 5) }), /^离线 · 连不上守护，数据暂停更新 · 上次更新 /)
  })

  test('连接状态：没问到之前不下结论，一次问不到再问一次，连着两次才算离线', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    let answer
    let asked = 0
    const health = createHealth(async () => {
      asked++
      if (answer === undefined) throw new Error('网络断了')
      return answer
    })
    const seen = []
    const stop = health.subscribe(() => seen.push(health.get()))
    assert.equal(health.get(), null)
    await settle()
    assert.deepEqual([asked, health.get()], [1, null])
    t.mock.timers.tick(1000)
    await settle()
    assert.deepEqual([asked, health.get()], [2, false])
    answer = true
    t.mock.timers.tick(5000)
    await settle()
    assert.equal(health.get(), true)
    // 抖一下：问不到时一秒后再问，中间一直是连着的
    answer = undefined
    t.mock.timers.tick(5000)
    await settle()
    answer = true
    t.mock.timers.tick(1000)
    await settle()
    assert.deepEqual([asked, health.get()], [5, true])
    // 服务端明确说守护不在，不用再确认
    answer = false
    t.mock.timers.tick(5000)
    await settle()
    assert.deepEqual(seen, [false, true, false])
    // 没人看就不问，再打开时先是上次的状态
    stop()
    t.mock.timers.tick(60_000)
    await settle()
    assert.deepEqual([asked, health.get()], [6, false])
  })

  test('连接状态：几处一起看只问一份，看的人换了也不会多问', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    let asked = 0
    const health = createHealth(async () => {
      asked++
      return true
    })
    const stops = [health.subscribe(() => {}), health.subscribe(() => {})]
    for (const stop of stops) stop()
    const stop = health.subscribe(() => {})
    await settle()
    assert.equal(asked, 1)
    t.mock.timers.tick(5000)
    await settle()
    assert.equal(asked, 2)
    stop()
  })

  test('shortcut parser handles routes, timeout, task actions and editing guards', () => {
    const g = parseShortcut({ key: 'g' }, { now: 100 })
    assert.equal(g.prefixAt, 100)
    // g g → Agent 页
    for (const [key, page] of Object.entries({ o: 'agents', g: 'agents', t: 'tasks', d: 'dispatch', k: 'skills', m: 'mcps', e: 'exec', c: 'changes' }))
      assert.equal(parseShortcut({ key }, { prefixAt: 100, now: 999 }).action, `route:${page}`)
    for (const key of ['s', 'a', 'n']) assert.equal(parseShortcut({ key }, { prefixAt: 100, now: 999 }).action, null)
    assert.equal(parseShortcut({ key: 'o' }, { prefixAt: 100, now: 1100 }).action, null)
    for (const [key, action] of Object.entries({ '?': 'help', Escape: 'escape', j: 'next', k: 'previous', i: 'inspector' })) {
      assert.equal(parseShortcut({ key }, { page: 'tasks' }).action, action)
      assert.equal(parseShortcut({ key, editing: true }, { page: 'tasks' }).action, null)
    }
    // 各页没有搜索框，「/」不绑定快捷键
    assert.equal(parseShortcut({ key: '/' }, { page: 'tasks' }).action, null)
    for (const guard of ['ctrlKey', 'metaKey', 'altKey', 'isComposing', 'repeat']) assert.equal(parseShortcut({ key: 'g', [guard]: true }).prefixAt, 0)
    // 左列表右详情的页面都能用 j、k 选条目，i 只在任务页
    for (const page of ['skills', 'mcps']) {
      assert.equal(parseShortcut({ key: 'j' }, { page }).action, 'next')
      assert.equal(parseShortcut({ key: 'k' }, { page }).action, 'previous')
      assert.equal(parseShortcut({ key: 'i' }, { page }).action, null)
    }
    for (const page of ['agents', 'exec', '']) assert.equal(parseShortcut({ key: 'j' }, { page }).action, null)
    assert.equal(parseShortcut({ key: 'k' }, { page: 'tasks', prefixAt: 100, now: 200 }).action, 'route:skills')
  })
}

// ===== web-status =====
{
  // Independent expected semantics, including every value accepted by each domain.
  const expected = {
    agent: {
      ready: ['ok', '可用'],
      online: ['ok', '在线'],
      offline: ['bad', '离线'],
      unreachable: ['bad', '不可达'],
      unknown: ['na', '未知'],
    },
    task: {
      completed: ['ok', '已完成'],
      working: ['run', '进行中'],
      submitted: ['run', '已提交'],
      pending: ['run', '等待中'],
      'input-required': ['warn', '等待答复'],
      'auth-required': ['warn', '等待审批'],
      failed: ['bad', '已失败'],
      rejected: ['bad', '已拒绝'],
      canceled: ['na', '已取消'],
      uncertain: ['warn', '结果未知'],
    },
    quota: { rate_limited: ['warn', '额度冷却中'], unknown: ['na', '额度未知'] },
    changeKind: {
      create: ['run', '新建'],
      update: ['run', '更新'],
      rollback: ['run', '回滚'],
      delete: ['bad', '删除'],
      distribute: ['ok', '下发'],
      undistribute: ['na', '撤下'],
    },
    changeResult: { synced: ['ok', '已同步'], removed: ['na', '已撤下'] },
    node: { 'version-behind': ['warn', '版本落后'] },
    mcpAuth: { connected: ['ok', '已登录'], 'login-required': ['warn', '待登录'], 'refresh-failed': ['bad', '需重新登录'] },
  }
  for (const [domain, values] of Object.entries(expected)) {
    test(`statusOf ${domain}: known, uppercase, unknown and empty values`, () => {
      for (const [value, [tone, label]] of Object.entries(values)) {
        for (const raw of [value, value.toUpperCase(), ...(domain === 'task' ? [`TASK_STATE_${value.toUpperCase().replaceAll('-', '_')}`] : [])]) {
          assert.deepEqual(statusOf(domain, raw), { tone, label, raw })
        }
      }
      assert.deepEqual(statusOf(domain, 'new-state'), { tone: 'na', label: 'new-state', raw: 'new-state' })
      for (const raw of [null, undefined, '']) assert.deepEqual(statusOf(domain, raw), { tone: 'na', label: '—', raw })
    })
  }
  test('statusEmpty: only null/undefined/empty-string count as empty', () => {
    for (const raw of [null, undefined, '']) assert.equal(statusEmpty(raw), true)
    for (const raw of [0, '0', 'na', 'failed', false]) assert.equal(statusEmpty(raw), false)
  })

  test('unknown domain and non-string raw values preserve their labels', () => {
    assert.deepEqual(statusOf('future', 42), { tone: 'na', label: '42', raw: 42 })
    assert.equal(statusOf('futureDomain', 'in').tone, 'na')
  })

  test('node alias registry: id hit, alias itself, unknown, object form', () => {
    registerNodeAliases([
      { nodeId: 'cloud-primary', alias: 'cloud' },
      { nodeId: 'laptop-primary', alias: 'laptop' },
      { nodeId: 'mac-primary', alias: 'mac' },
      { nodeId: null, alias: 'lonely' },
    ])
    // id 命中 → 别名
    assert.equal(nodeAlias('cloud-primary'), 'cloud')
    assert.equal(nodeIdentity('laptop-primary').alias, 'laptop')
    assert.equal(nodeIdentity('laptop-primary').id, 'laptop-primary')
    // 裸别名可查回 nodeId，同时保留原别名显示。
    assert.equal(nodeAlias('cloud'), null)
    assert.equal(nodeIdentity('cloud').alias, 'cloud')
    assert.equal(nodeIdentity('cloud').id, 'cloud-primary')
    assert.equal(refShortName('laptop-primary', 'codex'), 'laptop/codex')
    assert.equal(refShortName('laptop-primary'), 'laptop')
    // 管理员、助理这些发起方和 Agent 一个写法，在哪台设备就写哪台。
    for (const node of ['cloud', 'laptop', 'mac'])
      for (const role of [OPERATOR, ASSISTANT, 'mcp', AUTO_SYNC, LOCAL_CALLER]) assert.equal(refShortName(`${node}-primary`, role), `${node}/${role}`)
    assert.equal(refShortName('', OPERATOR), OPERATOR)
    // 未知值原样透传（含 -primary 后缀也不剥）
    assert.equal(nodeAlias('zeus'), null)
    assert.equal(nodeIdentity('zeus-primary').alias, 'zeus-primary')
    // 对象形态：alias 优先；无 alias 时经注册表解析 nodeId
    assert.deepEqual(nodeIdentity({ alias: 'cloud', nodeId: 'cloud-primary' }), { alias: 'cloud', id: 'cloud-primary' })
    assert.deepEqual(nodeIdentity({ nodeId: 'laptop-primary' }), { alias: 'laptop', id: 'laptop-primary' })
    assert.deepEqual(nodeIdentity({ nodeId: 'unknown-id' }), { alias: '—', id: 'unknown-id' })
  })

  test('节点配色与控制台所在节点和登记顺序无关', async () => {
    const aliases = ['laptop', 'server', 'desktop', 'new-node']
    const extra = []
    for (const local of aliases.slice(0, 3)) {
      const { nodeColor, registerNodeAliases } = await import('../apps/web/src/lib/api.js?local=' + local)
      const rows = aliases.map((alias) => ({ alias, nodeId: alias + '-primary', local: alias === local }))
      assert.deepEqual(
        rows.slice(0, 3).map((row) => nodeColor(row.nodeId)),
        [0, 1, 2],
      )
      const order = rows.slice(aliases.indexOf(local)).concat(rows.slice(0, aliases.indexOf(local)))
      for (const row of order) registerNodeAliases([row])
      for (const [i, row] of rows.entries()) {
        const color = nodeColor(row)
        if (i < 3) assert.equal(color, i)
        else {
          assert.ok(color >= 3 && color < 6)
          extra.push(color)
        }
        for (const key of [row.nodeId, row.alias]) assert.equal(nodeColor(key), color)
      }
    }
    assert.equal(new Set(extra).size, 1)
  })
}

// ===== web-offline =====
{
  test('offlineBoxes only shows explicit offline replicas, using mesh labels and fmtTime without raw errors', () => {
    const at = new Date(new Date().getFullYear(), 0, 2, 3, 4).toISOString()
    const offline = { nodeId: 'laptop-primary', alias: 'laptop', ok: true, sync: { at, online: false, error: 'private transport error' } }
    const input = [offline, { ...offline, nodeId: 'online', sync: { at, online: true } }, { nodeId: 'realtime', ok: true }, { nodeId: 'unknown', sync: { at } }]
    assert.deepEqual(offlineBoxes(input), [{ label: 'laptop（laptop-primary）', text: 'laptop（laptop-primary） 离线 · 数据截至 01-02 03:04' }])
    assert.deepEqual(errorBoxes(input), [{ label: 'unknown', text: '观察失败' }])
    assert.deepEqual(offlineBoxes(), [])
    assert.deepEqual(offlineBoxes(null), [])
    assert.equal(JSON.stringify(offlineBoxes(input)).includes('private transport error'), false)
    const oldAt = new Date(new Date().getFullYear() - 1, 10, 6, 23, 59).toISOString()
    assert.equal(offlineBoxes([{ nodeId: 'old', sync: { at: oldAt, online: false } }])[0].text, `old 离线 · 数据截至 ${fmtTime(oldAt)}`)
  })

  test('offlineBoxes merges task sources and clears on recovery or realtime fallback', () => {
    const sync = { online: false, at: '2026-11-20T01:02:00Z' }
    const sources = ['delegated', 'received'].map((kind) => ({ key: `node:${kind}`, mesh: 'node', nodeId: 'node', alias: 'laptop', kind, sync, items: [] }))
    assert.equal(offlineBoxes(sources).length, 1)
    const recovered = sources.map((s) => ({ ...s, sync: { ...sync, online: true } }))
    assert.deepEqual(offlineBoxes(recovered), [])
    assert.deepEqual(offlineBoxes(sources.map((s) => ({ ...s, sync: undefined }))), [])
  })

  test('任务来源带着最新的同步状态，节点恢复后不再提示离线', () => {
    for (const sync of [{ online: false, at: '2026-11-20T01:02:00Z' }, { online: true }, undefined]) {
      const [source] = taskSources([], [{ ok: true, nodeId: 'node', alias: 'node', sync, result: { items: [], total: 0 } }])
      assert.deepEqual(source.sync, sync)
      assert.equal(offlineBoxes([source]).length, sync?.online === false ? 1 : 0)
    }
  })
}

// ===== web-loading-bus =====
{
  test('同 key 重复运行（刷新节拍）不会因旧运行收尾而提前结束前台进度条', () => {
    const t = foregroundTracker()
    const first = t.enter('models|all')
    assert.equal(first.fresh, true)
    assert.equal(isLoading(), true)
    // 首查尚未返回时节拍触发第二次运行：旧 cleanup 不再结束计数，进度条保持
    const tick = t.enter('models|all')
    assert.equal(tick.fresh, false)
    assert.equal(isLoading(), true)
    first.done()
    assert.equal(isLoading(), false)
    tick.done()
    assert.equal(isLoading(), false)
  })

  test('key 变化结束旧计数并重新开始，旧运行迟到的 done 不影响新计数', () => {
    const t = foregroundTracker()
    const a = t.enter('a')
    const b = t.enter('b')
    assert.equal(b.fresh, true)
    assert.equal(isLoading(), true)
    a.done()
    assert.equal(isLoading(), true)
    b.done()
    assert.equal(isLoading(), false)
    assert.equal(t.enter('b').fresh, false)
    assert.equal(isLoading(), false)
  })

  test('同页两个跟踪器互不干扰；卸载时释放自己的计数', () => {
    const x = foregroundTracker(),
      y = foregroundTracker()
    const xa = x.enter('info'),
      ya = y.enter('channels')
    x.enter('info')
    xa.done()
    assert.equal(isLoading(), true)
    y.dispose()
    assert.equal(isLoading(), false)
    ya.done()
    assert.equal(isLoading(), false)
    assert.equal(y.enter('channels').fresh, true)
    y.dispose()
    assert.equal(isLoading(), false)
  })
}

// ===== 顶栏操作槽（header-action-bus） =====
{
  test('页面登记的顶栏操作：内容相同不重复通知，变化才通知，清空后撤下', () => {
    let notified = 0
    const off = subscribeHeaderAction(() => notified++)
    const policy = { label: '策略', href: '#/dispatch?tab=policy' }
    setHeaderAction(policy)
    assert.equal(notified, 1)
    assert.equal(getHeaderAction(), policy)
    setHeaderAction({ label: '策略', href: '#/dispatch?tab=policy' })
    assert.equal(notified, 1, '页面重渲染传入相同内容不通知')
    assert.equal(getHeaderAction(), policy, '快照保持原对象')
    setHeaderAction({ label: '其他', href: '#/x' })
    assert.equal(notified, 2)
    setHeaderAction(null)
    assert.equal(notified, 3)
    assert.equal(getHeaderAction(), null)
    setHeaderAction(null)
    assert.equal(notified, 3)
    off()
    setHeaderAction(policy)
    assert.equal(notified, 3, '退订后不再通知')
    setHeaderAction(null)
  })
}

// ===== web-lazy-route =====
{
  function memoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial))
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map }
  }

  test('chunk 加载失败：窗口外刷新一次并记时间，10 秒内再失败不再刷新', () => {
    const storage = memoryStorage()
    let reloads = 0
    const reload = () => {
      reloads++
    }
    assert.equal(reloadForStaleChunk({ storage, reload, now: 100_000 }), true)
    assert.equal(reloads, 1)
    assert.equal(storage.map.get(CHUNK_RELOAD_KEY), '100000')
    assert.equal(reloadForStaleChunk({ storage, reload, now: 105_000 }), false)
    assert.equal(reloads, 1)
    assert.equal(reloadForStaleChunk({ storage, reload, now: 111_000 }), true)
    assert.equal(reloads, 2)
  })

  test('存储不可用时改用地址标记：最多刷新一次，不会无限重载', () => {
    const broken = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('denied')
      },
    }
    const silent = { getItem: () => null, setItem: () => {} }
    for (const storage of [broken, silent, null]) {
      let reloads = 0
      const navs = []
      const env = {
        storage,
        reload: () => {
          reloads++
        },
        navigate: (u) => navs.push(u),
      }
      // 第一次失败：带上标记换地址，hash 和已有查询参数保留
      assert.equal(reloadForStaleChunk({ ...env, href: 'https://h.example/console/?embed=1#/tasks/x', now: 1_000_000 }), true)
      assert.equal(reloads, 0)
      assert.equal(navs.length, 1)
      const next = new URL(navs[0])
      assert.equal(next.searchParams.get('embed'), '1')
      assert.equal(next.searchParams.get(CHUNK_RELOAD_PARAM), '1000000')
      assert.equal(next.hash, '#/tasks/x')
      // 刷新后的页面再失败：地址已带标记，不再刷新，过多久都一样
      assert.equal(reloadForStaleChunk({ ...env, href: navs[0], now: 9_000_000 }), false)
      assert.equal(navs.length, 1)
    }
    // 没有地址信息时宁可不刷新
    assert.equal(
      reloadForStaleChunk({
        storage: null,
        reload: () => {
          throw new Error('不该刷新')
        },
        now: 1,
      }),
      false,
    )
  })

  test('loadChunk：成功原样返回；刷新期间保持挂起；刷新过后失败抛出原错误', async () => {
    const mod = { default: 'page' }
    assert.equal(await loadChunk(async () => mod, { storage: memoryStorage(), reload: () => {} }), mod)

    let reloads = 0
    const pending = loadChunk(
      async () => {
        throw new Error('404')
      },
      {
        storage: memoryStorage(),
        reload: () => {
          reloads++
        },
      },
    )
    const raced = await Promise.race([
      pending.then(
        () => 'settled',
        () => 'settled',
      ),
      new Promise((r) => setTimeout(() => r('pending'), 20)),
    ])
    assert.equal(raced, 'pending')
    assert.equal(reloads, 1)

    const recent = memoryStorage({ [CHUNK_RELOAD_KEY]: String(Date.now()) })
    await assert.rejects(
      loadChunk(
        async () => {
          throw new Error('404')
        },
        {
          storage: recent,
          reload: () => {
            reloads++
          },
        },
      ),
      /404/,
    )
    assert.equal(reloads, 1)
  })

  test('chunkLoader：预取与懒加载共用一次下载', async () => {
    let calls = 0
    const load = chunkLoader(async () => {
      calls++
      return { default: 'x' }
    })
    const [a, b] = await Promise.all([load(), load()])
    assert.equal(a, b)
    assert.equal(calls, 1)
  })

  test('按需加载的组件：代码没到先显示占位，已经下载好的直接显示', async () => {
    const load = chunkLoader(async () => ({ Panel: ({ name }) => `面板 ${name}` }))
    const View = lazyFrom(load, 'Panel')
    const shown = () => renderToStaticMarkup(createElement(View, { name: '总览', fallback: '占位' }))
    assert.equal(shown(), '占位')
    await load()
    assert.equal(shown(), '面板 总览')
  })

  test('按需加载出错时只替换页面或面板内容，切换时分别重置', () => {
    const app = webSource('app/App.jsx')
    const ws = webSource('features/assistant/AssistantWorkspace.jsx')
    assert.match(app, /<LazyErrorBoundary key=\{page\.key\}>\s*\{renderPage\(\)\}\s*<\/LazyErrorBoundary>/)
    assert.match(ws, /<LazyErrorBoundary key=\{panel\}>\s*<View fallback=[\s\S]{0,120}? \/>\s*<\/LazyErrorBoundary>/)
    const boundary = webSource('components/LazyErrorBoundary.jsx')
    assert.match(boundary, /static getDerivedStateFromError/)
    assert.match(boundary, /window\.location\.reload\(\)/)
  })
}

// ===== PWA：manifest、Service Worker 与静态提供 =====
// provenance: synthetic — fake caches/network driving the built apps/web/dist/sw.js; real dist files on disk.
{
  const NOT_HANDLED = Symbol('not handled')
  // 最小 Service Worker 运行环境：事件表、按名分组的假缓存、可编程的网络应答
  function worker(scope = `http://127.0.0.1:9910/`) {
    const handlers = {}
    const store = new Map()
    const net = []
    const calls = { skipWaiting: 0, claim: 0 }
    const cache = (name) => {
      if (!store.has(name)) store.set(name, new Map())
      return store.get(name)
    }
    const sandbox = {
      URL,
      Request,
      Response,
      console,
      self: null,
      addEventListener(type, handler) {
        handlers[type] = handler
      },
      location: { origin: new URL(scope).origin },
      registration: { scope },
      skipWaiting: async () => {
        calls.skipWaiting++
      },
      clients: {
        claim: async () => {
          calls.claim++
        },
        matchAll: async () => [],
        openWindow: async () => {},
      },
      caches: {
        // 与浏览器一致：缓存删掉之后，已经打开的句柄写进去的内容不会让它重新出现
        open: async (name) => {
          const entries = cache(name)
          return {
            put: async (req, res) => {
              entries.set(String(req), res)
            },
            match: async (req) => entries.get(String(req)),
          }
        },
        match: async (req) => {
          const url = String(req)
          for (const m of store.values()) if (m.has(url)) return m.get(url)
          return undefined
        },
        keys: async () => [...store.keys()],
        delete: async (name) => store.delete(name),
      },
      fetch: async (input, init) => {
        // 页面请求用普通对象模拟（Node 的 Request 不接受 navigate 模式）
        const request = new Request(input instanceof Request || input instanceof URL || typeof input === 'string' ? input : input.url, {
          method: input.method,
          cache: input.cache,
          redirect: input.redirect,
        })
        net.push(request.url)
        const reply = net.replies[request.url] ?? net.default ?? ok()
        if (reply instanceof Error) throw reply
        return reply
      },
    }
    net.replies = {}
    sandbox.self = sandbox
    runInNewContext(readFileSync(join(WEB_DIST, 'sw.js'), 'utf8'), sandbox, { filename: 'sw.js' })
    return {
      handlers,
      net,
      calls,
      store,
      async fire(type, event = {}) {
        if (!handlers[type]) return NOT_HANDLED
        return await handlers[type](event)
      },
      async fetch(url, { method = 'GET', mode = 'cors' } = {}) {
        let responded = false
        // 页面请求用普通对象模拟（Node 的 Request 不接受 navigate 模式）
        const request = mode === 'navigate' ? { method, url, mode } : new Request(url, { method, mode })
        // 处理函数自身没有返回值，结果经 respondWith 交出
        let response
        await this.fire('fetch', {
          request,
          respondWith(promise) {
            responded = true
            response = promise
          },
        })
        return responded ? response : NOT_HANDLED
      },
      // install/activate 经 waitUntil 交出真正的任务，这里把它取出来等它完成
      async lifecycle(type) {
        let pending
        const result = await this.fire(type, {
          waitUntil: (p) => {
            pending = p
          },
        })
        return result === NOT_HANDLED ? result : pending
      },
      async install() {
        return this.lifecycle('install')
      },
      async activate() {
        return this.lifecycle('activate')
      },
    }
  }
  const ok = (status = 200, type = 'basic') => Object.defineProperty(new Response(status === 200 ? 'asset' : null, { status }), 'type', { value: type })
  const redirect = () => Object.defineProperty(new Response(null, { status: 302 }), 'status', { value: 0 })
  const WORKER_SRC = readFileSync(join(WEB_DIST, 'sw.js'), 'utf8')
  // 缓存名里的版本号跟随产品版本（package.json），升版本时不用改这里
  const PRODUCT_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  const PRECACHE_NAME = [...WORKER_SRC.matchAll(new RegExp(`console-${PRODUCT_VERSION.replaceAll('.', '\\.')}-([0-9a-f]{10})`, 'g'))][0][0]

  test('PWA 静态文件：manifest、iOS meta、图标与安全区入口齐全，默认落到助手页', () => {
    const manifest = JSON.parse(readFileSync(join(WEB_DIST, 'manifest.webmanifest'), 'utf8'))
    assert.equal(manifest.display, 'standalone')
    assert.equal(manifest.start_url, './#/assistant')
    assert.equal(manifest.scope, './')
    assert.equal(manifest.theme_color, '#2f6bed')
    assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i)
    assert.equal(manifest.name, 'Agent Mesh')
    assert.ok(manifest.short_name.length <= 12)
    const sizes = manifest.icons.map((i) => i.sizes)
    assert.ok(sizes.includes('192x192') && sizes.includes('512x512'))
    for (const icon of manifest.icons) {
      assert.match(icon.purpose, /\bmaskable\b/)
      assert.ok(existsSync(join(WEB_DIST, icon.src)))
    }
    assert.ok(existsSync(join(WEB_DIST, 'icons/apple-touch-icon.png')))
    // PNG 头第 16–23 字节是宽、高
    for (const [name, size] of [
      ['apple-touch-icon.png', 180],
      ['icon-192.png', 192],
      ['icon-512.png', 512],
    ]) {
      const png = readFileSync(join(WEB_DIST, 'icons', name))
      assert.equal(png.subarray(1, 4).toString(), 'PNG')
      assert.equal(png.readUInt32BE(16), size)
      assert.equal(png.readUInt32BE(20), size)
    }
    const html = readFileSync(join(WEB_DIST, 'index.html'), 'utf8')
    assert.match(html, /rel="manifest" href="\.\/manifest\.webmanifest"/)
    assert.match(html, /rel="apple-touch-icon" sizes="180x180" href="\.\/icons\/apple-touch-icon\.png"/)
    assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/)
    assert.match(html, /name="apple-mobile-web-app-status-bar-style" content="black-translucent"/)
    assert.match(html, /name="apple-mobile-web-app-title" content="Agent Mesh"/)
    assert.match(html, /name="theme-color"/)
    assert.match(html, /viewport-fit=cover/)
    // 默认路由：没有 hash 时进入助理页（与桌面端一致）
    assert.ok(hasCode(webSource('app/App.jsx'), "page: parts[0] || 'assistant'"))
  })

  test('web 控制台以正确的类型和缓存策略提供 manifest、sw.js 与图标', async (t) => {
    const n = await node(t)
    const web = await new WebConsole({ config: n.config, port: 0, socket: n.socket }).start()
    t.after(() => web.close())
    for (const [path, type] of [
      ['/manifest.webmanifest', 'application/manifest+json'],
      ['/sw.js', 'text/javascript'],
      ['/icons/apple-touch-icon.png', 'image/png'],
      ['/icons/icon-192.png', 'image/png'],
      ['/icons/icon-512.png', 'image/png'],
    ]) {
      const res = await fetch(web.url + path.slice(1))
      assert.equal(res.status, 200, path)
      assert.ok(res.headers.get('content-type').startsWith(type), `${path}: ${res.headers.get('content-type')}`)
      assert.equal(res.headers.get('cache-control'), 'no-cache')
    }
    assert.equal((await fetch(web.url + 'icons/none.png')).status, 404)
    assert.equal((await fetch(web.url + '../package.json')).status, 404)
  })

  test('Service Worker 只缓存静态资源：/api、非 GET、跨源与作用域外请求不拦截', async () => {
    const w = worker()
    for (const [url, init] of [
      ['http://127.0.0.1:9910/api/query', { method: 'POST' }],
      ['http://127.0.0.1:9910/api/version'],
      ['http://127.0.0.1:9910/api/transcript?taskId=1'],
      ['http://127.0.0.1:9910/healthz'],
      ['https://evil.example/assets/x.js'],
      ['http://127.0.0.1:9911/assets/x.js'],
    ])
      assert.equal(await w.fetch(url, init), NOT_HANDLED, url)
    assert.equal(w.net.length, 0)
  })

  test('Service Worker 安装时预缓存本版本全部静态文件，激活时清掉旧版本缓存', async () => {
    const w = worker()
    w.store.set('console-6.0.1-oldbuild0000', new Map([['http://127.0.0.1:9910/assets/old.js', ok()]]))
    w.store.set('unrelated-cache', new Map())
    assert.match(PRECACHE_NAME, new RegExp(`^console-${PRODUCT_VERSION.replaceAll('.', '\\.')}-`))
    await w.install()
    assert.equal(w.calls.skipWaiting, 1)
    const cached = [...w.store.get(PRECACHE_NAME).keys()]
    assert.ok(cached.includes('http://127.0.0.1:9910/index.html'))
    assert.ok(cached.includes('http://127.0.0.1:9910/manifest.webmanifest'))
    assert.ok(cached.some((url) => url.endsWith('/icons/icon-512.png')))
    assert.ok(cached.some((url) => url.endsWith('/sw.js')) === false)
    await w.activate()
    assert.equal(w.calls.claim, 1)
    assert.deepEqual([...w.store.keys()].sort(), [PRECACHE_NAME, 'unrelated-cache'].sort())
  })

  test('Service Worker 不缓存鉴权跳转和非 200：预缓存遇到 302 时安装失败并保留旧版本', async () => {
    const w = worker()
    w.store.set('console-6.0.1-oldbuild0000', new Map())
    w.net.replies['http://127.0.0.1:9910/index.html'] = redirect()
    await assert.rejects(w.install(), /precache failed/)
    assert.equal(w.calls.skipWaiting, 0)
    assert.deepEqual([...w.store.keys()], ['console-6.0.1-oldbuild0000'])
    const w2 = worker()
    w2.net.default = ok(404)
    await assert.rejects(w2.install(), /precache failed/)
    const w3 = worker()
    w3.net.default = ok(200, 'cors')
    await assert.rejects(w3.install(), /precache failed/)
  })

  test('Service Worker 页面直接从本版本缓存打开，不等网络；去登录的地址和其他页面不拦截', async () => {
    const w = worker()
    w.net.replies['http://127.0.0.1:9910/index.html'] = Object.defineProperty(new Response('<title>Agent Mesh 控制台</title>'), 'type', { value: 'basic' })
    await w.install()
    const nav = { mode: 'navigate' }
    w.net.length = 0
    w.net.default = new Error('offline')
    const page = await w.fetch('http://127.0.0.1:9910/', nav)
    assert.match(await page.text(), /Agent Mesh/)
    assert.equal(w.net.length, 0)
    for (const url of ['http://127.0.0.1:9910/?sign-in=1', 'http://127.0.0.1:9910/cdn-cgi/access/logout'])
      assert.equal(await w.fetch(url, nav), NOT_HANDLED, url)
  })

  test('Service Worker 没有缓存的页面时照常走网络，登录跳转原样放行', async () => {
    const w = worker()
    w.net.default = redirect()
    const login = await w.fetch('http://127.0.0.1:9910/', { mode: 'navigate' })
    assert.equal(login.status, 0, '302 表现为 opaqueredirect，交给浏览器跟随')
    assert.equal(w.store.get(PRECACHE_NAME)?.size ?? 0, 0)
  })

  test('Service Worker 安装新版本时，旧版本存过的带哈希文件不再下载', async () => {
    const w = worker()
    await w.install()
    const assets = [...w.store.get(PRECACHE_NAME).keys()].filter((url) => url.includes('/assets/'))
    const next = worker()
    next.store.set('console-6.0.1-oldbuild0000', new Map(assets.map((url) => [url, ok()])))
    await next.install()
    assert.deepEqual(
      next.net.filter((url) => url.includes('/assets/')),
      [],
    )
    assert.ok(next.net.includes('http://127.0.0.1:9910/index.html'))
    assert.equal([...next.store.get(PRECACHE_NAME).keys()].length, [...w.store.get(PRECACHE_NAME).keys()].length)
  })

  test('Service Worker 哈希产物缓存优先，非 200 不入缓存', async () => {
    const w = worker()
    await w.install()
    const url = 'http://127.0.0.1:9910/assets/late-AbCdEfGh.js'
    w.net.default = ok(200)
    assert.equal(await w.fetch(url), w.net.default)
    w.net.replies[url] = new Error('offline')
    assert.match(await (await w.fetch(url)).text(), /asset/)
    const w2 = worker()
    await w2.install()
    const bad = ok(503)
    w2.net.default = bad
    assert.equal(await w2.fetch(url), bad)
    w2.net.replies[url] = new Error('offline')
    await assert.rejects(w2.fetch(url), /offline/)
  })
}

test('console type tokens merge independently of foreground colors', async () => {
  const { cn } = await import('../apps/web/src/lib/utils.js')
  assert.equal(cn('text-ui-stat font-semibold', 'text-ok'), 'text-ui-stat font-semibold text-ok')
  assert.equal(cn('text-ui text-ok', 'text-ui-body text-bad'), 'text-ui-body text-bad')
})
