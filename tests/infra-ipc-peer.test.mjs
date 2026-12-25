import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import test from 'node:test'
import { RpcPeer } from '@agent-mesh/infra/ipc'
import { PeerClient, readJSON } from '@agent-mesh/infra/peer-client'
import { MeshError } from '@agent-mesh/kernel/errors'
import { until } from './helpers.mjs'

// infra/ipc 的背压阈值、行分帧、断线和超时拒绝，以及 infra/peer-client 的响应体上限。
function fakeSocket() {
  const s = new EventEmitter()
  s.writableLength = 0
  s.writes = []
  s.write = (d) => s.writes.push(d)
  s.destroy = (e) => {
    s.destroyed = e ?? true
    s.emit('close')
  }
  return s
}

test('infra/ipc：8 MiB 写积压背压逐字钉死（-32050 IPC consumer too slow）', () => {
  const s = fakeSocket()
  s.writableLength = 8388608
  const peer = new RpcPeer(s)
  assert.throws(
    () => peer.send({ jsonrpc: '2.0', method: 'x' }),
    (e) => e instanceof MeshError && e.code === -32050 && e.message === 'IPC consumer too slow',
  )
})

test('infra/ipc：积压时连错误应答也发不出去，就断开连接，不让进程退出', async () => {
  const s = fakeSocket()
  const peer = new RpcPeer(s, async () => 'x')
  s.writableLength = 8388608
  await peer.receive(JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'x' }))
  assert.ok(s.destroyed)
  assert.deepEqual(s.writes, [])
})

test('infra/ipc：按行分帧——跨 data 事件重组 + id 关联应答', async () => {
  const s = fakeSocket()
  const peer = new RpcPeer(s)
  const p = peer.request('ping', { a: 1 }, 1000)
  const sent = JSON.parse(s.writes[0])
  assert.equal(sent.method, 'ping')
  assert.deepEqual(sent.params, { a: 1 })
  assert.ok(s.writes[0].endsWith('\n'), '帧必须以 \\n 结尾')
  const frame = JSON.stringify({ jsonrpc: '2.0', id: sent.id, result: 'pong' }) + '\n'
  s.emit('data', Buffer.from(frame.slice(0, 10)))
  s.emit('data', Buffer.from(frame.slice(10)))
  assert.equal(await p, 'pong')
})

test('infra/ipc：断线拒绝全部 pending（-32050 CONNECTION_LOST），超时拒绝逐字（TIMEOUT）', async () => {
  const s = fakeSocket()
  const peer = new RpcPeer(s)
  const pending = peer.request('ping')
  const lost = assert.rejects(pending, (e) => e instanceof MeshError && e.code === -32050 && e.reason === 'CONNECTION_LOST' && e.message === 'IPC disconnected')
  s.destroy()
  await lost
  assert.ok(peer.closed)
  const s2 = fakeSocket()
  const peer2 = new RpcPeer(s2)
  // request 超时定时器按设计 unref（不吊住进程）：断言期间用 until 的轮询定时器保住
  // 事件循环活性，否则空循环下定时器不会到期。
  let finished = false
  const timedOut = assert.rejects(
    peer2.request('ping', {}, 20).finally(() => {
      finished = true
    }),
    (e) => e instanceof MeshError && e.code === -32050 && e.reason === 'TIMEOUT' && e.message === 'IPC request timed out',
  )
  await until(() => finished)
  await timedOut
})

test('infra/ipc：取消不算故障、不写日志；意外异常只回固定文案，原因写到 stderr', async (t) => {
  const logged = t.mock.method(process.stderr, 'write', () => true)
  const s = fakeSocket()
  const thrown = { stop: () => AbortSignal.abort().throwIfAborted(), crash: () => JSON.parse('synthetic-secret-marker') }
  new RpcPeer(s, (method) => thrown[method]())
  for (const method of Object.keys(thrown)) s.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: method, method })}\n`))
  await until(() => s.writes.length === 2)
  const [stop, crash] = s.writes.map((line) => JSON.parse(line).error)
  assert.equal(stop.code, -32050)
  assert.equal(stop.reason ?? stop.data?.[0]?.reason, 'CANCELLED')
  assert.deepEqual(crash, { code: -32603, message: 'Internal IPC error' })
  assert.equal(logged.mock.callCount(), 1)
  assert.match(logged.mock.calls[0].arguments[0], /^\[ipc\] internal error on crash: SyntaxError/)
})

test('infra/peer：readJSON 默认上限 2 MiB，超限、空响应和非 JSON 都报 -32006', async () => {
  const stream = (n) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(n))
          c.close()
        },
      }),
    )
  await assert.rejects(readJSON(stream(2097153)), (e) => e instanceof MeshError && e.code === -32006 && e.message === 'Response exceeds size limit')
  assert.deepEqual(await readJSON(new Response('{"a":1}')), { a: 1 })
  await assert.rejects(readJSON(new Response(null)), (e) => e instanceof MeshError && e.code === -32006)
  await assert.rejects(readJSON(new Response('not json')), (e) => e instanceof MeshError && e.code === -32006 && e.message === 'Invalid JSON response')
})

test('T1 IPC 往返保留 MeshError metadata', async () => {
  const s = fakeSocket()
  const peer = new RpcPeer(s)
  const req = peer.request('test.method', {}, 5000)

  const sent = JSON.parse(s.writes[0])
  const errPayload = {
    code: -32004,
    message: 'Peer unreachable',
    data: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        domain: 'agent-mesh',
        reason: 'PEER_UNREACHABLE',
        metadata: { peer: 'cloud/dsh', cause: 'ECONNREFUSED' },
      },
    ],
  }

  const frame = JSON.stringify({ jsonrpc: '2.0', id: sent.id, error: errPayload }) + '\n'
  s.emit('data', Buffer.from(frame))

  await assert.rejects(req, (e) => {
    assert.ok(e instanceof MeshError)
    assert.equal(e.code, -32004)
    assert.equal(e.reason, 'PEER_UNREACHABLE')
    assert.deepEqual(e.metadata, { peer: 'cloud/dsh', cause: 'ECONNREFUSED' })
    return true
  })
})

test('T1 peer-client 包装网络错误：ECONNREFUSED、timeout 与 caller abort', async (t) => {
  // 1. ECONNREFUSED
  const server = http.createServer((_req, res) => res.end())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))

  const client = new PeerClient({
    peers: {
      'test-peer': {
        alias: 'synthetic',
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'tok',
        timeoutMs: 2000,
      },
    },
  })

  client.lastSeen = (target) => (target === 'test-peer' ? '2026-11-04T07:00:00.000Z' : null)

  await assert.rejects(client.discover('test-peer/one'), (e) => {
    assert.ok(e instanceof MeshError)
    assert.equal(e.code, -32004)
    assert.equal(e.reason, 'PEER_UNREACHABLE')
    assert.equal(e.metadata?.peer, 'test-peer/one')
    assert.equal(e.metadata?.cause, 'ECONNREFUSED')
    assert.equal(e.metadata?.lastSeenAt, '2026-11-04T07:00:00.000Z')
    assert.match(e.message, /Peer test-peer\/one is unreachable \(ECONNREFUSED\); last seen/)
    return true
  })

  await assert.rejects(client.rpc('test-peer', 'mesh.node.agents'), (e) => {
    assert.ok(e instanceof MeshError)
    assert.equal(e.code, -32004)
    assert.equal(e.reason, 'PEER_UNREACHABLE')
    assert.equal(e.metadata?.cause, 'ECONNREFUSED')
    return true
  })

  // 2. Timeout
  const slowServer = http.createServer(() => {
    // accept but never respond
  })
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve))
  t.after(() => slowServer.close())
  const slowPort = slowServer.address().port

  const timeoutClient = new PeerClient({
    peers: {
      'slow-peer': {
        alias: 'synthetic',
        baseUrl: `http://127.0.0.1:${slowPort}`,
        token: 'tok',
        timeoutMs: 50,
      },
    },
  })

  await assert.rejects(timeoutClient.rpc('slow-peer', 'mesh.node.agents'), (e) => {
    assert.ok(e instanceof MeshError)
    assert.equal(e.code, -32004)
    assert.equal(e.reason, 'PEER_UNREACHABLE')
    assert.equal(e.metadata?.cause, 'timeout')
    assert.match(e.message, /Peer slow-peer is unreachable \(timeout\)/)
    return true
  })

  // 3. Caller signal abort 原样抛出，不包装为 PEER_UNREACHABLE
  const ac = new AbortController()
  ac.abort(new Error('User cancellation'))
  await assert.rejects(timeoutClient.rpc('slow-peer', 'mesh.node.agents', {}, ac.signal), (e) => {
    assert.ok(!(e instanceof MeshError) || e.reason !== 'PEER_UNREACHABLE')
    return true
  })
})
