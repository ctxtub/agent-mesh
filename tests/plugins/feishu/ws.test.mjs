import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { decodeFrame, encodeFrame, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, frameHeadersToRecord } from '../../../packages/channel/channel-feishu/lib/frame.js'
import { FeishuWsClient } from '../../../packages/channel/channel-feishu/lib/ws.js'

function createFakeTimers() {
  let now = 1_000_000
  let nextId = 1
  const timers = new Map()

  const setTimeout = (fn, ms = 0) => {
    const id = nextId++
    timers.set(id, { id, at: now + Math.max(0, ms), delay: ms, fn })
    return id
  }
  const clearTimeout = (id) => {
    timers.delete(id)
  }
  const advanceBy = async (ms) => {
    const target = now + ms
    while (true) {
      let earliest = null
      for (const entry of timers.values()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))) {
          earliest = entry
        }
      }
      if (!earliest) break
      timers.delete(earliest.id)
      now = earliest.at
      earliest.fn()
      await new Promise((r) => globalThis.setImmediate(r))
    }
    now = target
  }

  return {
    now: () => now,
    setTimeout,
    clearTimeout,
    advanceBy,
    pendingDelays: () => [...timers.values()].map((t) => ({ at: t.at, delay: t.delay })),
    pendingCount: () => timers.size,
  }
}

function createFakeWebSocketClass() {
  const instances = []

  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0 // CONNECTING
      this.binaryType = 'blob'
      this.sent = []
      this.closedCount = 0
      this._listeners = new Map()
      instances.push(this)
    }

    addEventListener(type, fn) {
      let set = this._listeners.get(type)
      if (!set) {
        set = new Set()
        this._listeners.set(type, set)
      }
      set.add(fn)
    }

    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn)
    }

    _emit(type, event = {}) {
      for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event)
    }

    send(data) {
      this.sent.push(Uint8Array.from(data))
    }

    close() {
      this.closedCount += 1
      if (this.readyState === 3) return
      this.readyState = 3
      this._emit('close', {})
    }

    serverOpen() {
      this.readyState = 1
      this._emit('open', {})
    }

    serverMessage(bytes) {
      this._emit('message', { data: bytes })
    }

    serverClose() {
      this.readyState = 3
      this._emit('close', {})
    }

    serverError() {
      this._emit('error', {})
    }
  }

  return { FakeWebSocket, instances }
}

async function startEndpointServer(handler) {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    await handler(req, body, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => globalThis.setImmediate(r))
  }
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => globalThis.setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

test('ws client fetches endpoint, pings on interval, updates config on pong, merges fragments, and sends ack frame', async (t) => {
  const endpointRequests = []
  const srv = await startEndpointServer((req, body, res) => {
    endpointRequests.push({ url: req.url, method: req.method, body })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          URL: 'wss://ws.feishu.local/ws/v2?device_id=dev1&service_id=42001',
          ClientConfig: {
            PingInterval: 30,
            ReconnectCount: -1,
            ReconnectInterval: 10,
            ReconnectNonce: 4,
          },
        },
      }),
    )
  })
  t.after(() => srv.close())

  const clock = createFakeTimers()
  const { FakeWebSocket, instances } = createFakeWebSocketClass()
  const received = []
  const states = []

  const client = new FeishuWsClient({
    appId: 'cli_ws_test',
    appSecret: 'secret-ws-value',
    origin: srv.origin,
    WebSocket: FakeWebSocket,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onData: async (payload, headers) => {
      received.push({ text: payload.toString('utf8'), headers })
    },
    onStateChange: (s) => states.push(s),
  })
  t.after(() => client.close())

  client.start()
  await waitFor(() => instances.length === 1)

  assert.equal(endpointRequests.length, 1)
  assert.equal(endpointRequests[0].url, '/callback/ws/endpoint')
  assert.deepEqual(endpointRequests[0].body, { AppID: 'cli_ws_test', AppSecret: 'secret-ws-value' })
  assert.equal(instances.length, 1)

  const ws = instances[0]
  ws.serverOpen()
  assert.equal(client.state, 'connected')
  assert.deepEqual(states, ['connecting', 'connected'])

  // Initial ping sent on open
  assert.equal(ws.sent.length, 1)
  const ping1 = decodeFrame(ws.sent[0])
  assert.equal(ping1.method, FRAME_METHOD_CONTROL)
  assert.equal(ping1.service, 42001)
  assert.deepEqual(frameHeadersToRecord(ping1.headers), { type: 'ping' })

  // Advance 30s -> second ping
  await clock.advanceBy(30_000)
  assert.equal(ws.sent.length, 2)

  // Server sends pong updating PingInterval to 12s
  ws.serverMessage(
    encodeFrame({
      SeqID: 0n,
      LogID: 0n,
      service: 42001,
      method: FRAME_METHOD_CONTROL,
      headers: [{ key: 'type', value: 'pong' }],
      payload: Buffer.from(JSON.stringify({ PingInterval: 12, ReconnectCount: 5, ReconnectInterval: 8, ReconnectNonce: 2 })),
    }),
  )
  await flushMicrotasks()
  assert.equal(client.config.pingIntervalMs, 12_000)
  assert.equal(client.config.reconnectCount, 5)

  // Advance 12s -> third ping fires under updated interval
  await clock.advanceBy(12_000)
  assert.equal(ws.sent.length, 3)

  // Send 3-part fragmented event out of order (seq 2, 0, 1)
  const fullPayload = Buffer.from(JSON.stringify({ hello: '飞书分片消息', n: 123 }), 'utf8')
  const part0 = fullPayload.subarray(0, 10)
  const part1 = fullPayload.subarray(10, 22)
  const part2 = fullPayload.subarray(22)

  const makeFrag = (seq, chunk) =>
    encodeFrame({
      SeqID: 100n + BigInt(seq),
      LogID: 9001n,
      service: 42001,
      method: FRAME_METHOD_DATA,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'frag-msg-1' },
        { key: 'sum', value: '3' },
        { key: 'seq', value: String(seq) },
        { key: 'trace_id', value: 'trace-xyz' },
      ],
      payload: chunk,
      LogIDNew: 'log-new-9001',
    })

  ws.serverMessage(makeFrag(2, part2))
  ws.serverMessage(makeFrag(0, part0))
  await flushMicrotasks()
  assert.equal(received.length, 0)
  assert.equal(ws.sent.length, 3) // no ack yet

  ws.serverMessage(makeFrag(1, part1))
  await flushMicrotasks()
  assert.equal(received.length, 1)
  assert.equal(received[0].text, fullPayload.toString('utf8'))
  assert.equal(received[0].headers.message_id, 'frag-msg-1')
  assert.equal(received[0].headers.trace_id, 'trace-xyz')

  // Verify ack frame
  assert.equal(ws.sent.length, 4)
  const ack = decodeFrame(ws.sent[3])
  assert.equal(ack.SeqID, 101n)
  assert.equal(ack.LogID, 9001n)
  assert.equal(ack.service, 42001)
  assert.equal(ack.method, FRAME_METHOD_DATA)
  assert.equal(ack.LogIDNew, 'log-new-9001')
  const ackHeaders = frameHeadersToRecord(ack.headers)
  assert.equal(ackHeaders.message_id, 'frag-msg-1')
  assert.match(ackHeaders.biz_rt, /^\d+$/)
  assert.deepEqual(JSON.parse(Buffer.from(ack.payload).toString('utf8')), { code: 200 })

  // Non-event data frame (e.g. card) is ignored
  ws.serverMessage(
    encodeFrame({
      SeqID: 200n,
      LogID: 9002n,
      service: 42001,
      method: FRAME_METHOD_DATA,
      headers: [{ key: 'type', value: 'card' }],
      payload: Buffer.from('{}'),
    }),
  )
  await flushMicrotasks()
  assert.equal(received.length, 1)
  assert.equal(ws.sent.length, 4)
})

test('ws client replies with code 500 ack when onData throws', async (t) => {
  const srv = await startEndpointServer((_req, _body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          URL: 'wss://ws.feishu.local/ws/v2?service_id=88',
          ClientConfig: { PingInterval: 60, ReconnectCount: 0, ReconnectInterval: 10, ReconnectNonce: 0 },
        },
      }),
    )
  })
  t.after(() => srv.close())

  const clock = createFakeTimers()
  const { FakeWebSocket, instances } = createFakeWebSocketClass()
  const errors = []

  const client = new FeishuWsClient({
    appId: 'cli_err_ack',
    appSecret: 'secret-err-ack',
    origin: srv.origin,
    WebSocket: FakeWebSocket,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onData: async () => {
      throw new Error('handler boom')
    },
    onError: (err) => errors.push(err.message),
  })
  t.after(() => client.close())

  client.start()
  await waitFor(() => instances.length === 1)
  const ws = instances[0]
  ws.serverOpen()

  ws.serverMessage(
    encodeFrame({
      SeqID: 55n,
      LogID: 66n,
      service: 88,
      method: FRAME_METHOD_DATA,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'boom-1' },
        { key: 'sum', value: '1' },
        { key: 'seq', value: '0' },
      ],
      payload: Buffer.from('{"test":1}'),
    }),
  )
  await flushMicrotasks()
  assert.equal(ws.sent.length, 2)
  const ack = decodeFrame(ws.sent[1])
  assert.deepEqual(JSON.parse(Buffer.from(ack.payload).toString('utf8')), { code: 500 })
  assert.ok(errors.some((m) => m.includes('handler boom')))
})

test('ws client reconnects with interval + jitter and stops completely after close()', async (t) => {
  let endpointCalls = 0
  const srv = await startEndpointServer((_req, _body, res) => {
    endpointCalls += 1
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          URL: 'wss://ws.feishu.local/ws/v2?service_id=99',
          ClientConfig: {
            PingInterval: 60,
            ReconnectCount: -1,
            ReconnectInterval: 10,
            ReconnectNonce: 6,
          },
        },
      }),
    )
  })
  t.after(() => srv.close())

  const clock = createFakeTimers()
  const { FakeWebSocket, instances } = createFakeWebSocketClass()

  const client = new FeishuWsClient({
    appId: 'cli_reconn',
    appSecret: 'secret-reconn',
    origin: srv.origin,
    WebSocket: FakeWebSocket,
    now: clock.now,
    random: () => 0.5, // 10s + floor(0.5 * 6s) = 13s
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onData: () => {},
  })

  client.start()
  await waitFor(() => instances.length === 1)
  instances[0].serverOpen()
  assert.equal(client.state, 'connected')

  // Disconnect -> reconnect scheduled at 13,000 ms
  instances[0].serverClose()
  assert.equal(client.state, 'connecting')
  await clock.advanceBy(12_999)
  assert.equal(endpointCalls, 1)
  assert.equal(instances.length, 1)

  await clock.advanceBy(1)
  await waitFor(() => instances.length === 2)
  assert.equal(endpointCalls, 2)
  instances[1].serverOpen()
  assert.equal(client.state, 'connected')

  // Close stops pings and prevents any future reconnect even if socket closes
  await client.close()
  assert.equal(client.state, 'stopped')
  assert.equal(clock.pendingCount(), 0)
  instances[1].serverClose()
  await clock.advanceBy(120_000)
  await flushMicrotasks()
  assert.equal(endpointCalls, 2)
  assert.equal(instances.length, 2)
})

test('ws client honors finite ReconnectCount and redacts AppSecret in endpoint errors', async (t) => {
  const secret = 'super-secret-app-value-999'
  let mode = 'auth-fail'
  const srv = await startEndpointServer((_req, _body, res) => {
    if (mode === 'auth-fail') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 514, msg: `auth failed for ${secret}` }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          URL: 'wss://ws.feishu.local/ws/v2?service_id=7',
          ClientConfig: { PingInterval: 60, ReconnectCount: 2, ReconnectInterval: 5, ReconnectNonce: 0 },
        },
      }),
    )
  })
  t.after(() => srv.close())

  const clock = createFakeTimers()
  const { FakeWebSocket, instances } = createFakeWebSocketClass()
  const errors = []

  const authClient = new FeishuWsClient({
    appId: 'cli_err',
    appSecret: secret,
    origin: srv.origin,
    WebSocket: FakeWebSocket,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onData: () => {},
    onError: (err, fatal) => errors.push({ message: err.message, fatal }),
  })
  authClient.start()
  await waitFor(() => authClient.state === 'error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].fatal, true)
  assert.equal(errors[0].message.includes(secret), false)
  assert.equal(errors[0].message.includes('[REDACTED]'), true)
  await authClient.close()

  // Now test finite ReconnectCount = 2 exhaustion on repeated handshake failure
  mode = 'ws-fail'
  const errors2 = []
  const finiteClient = new FeishuWsClient({
    appId: 'cli_finite',
    appSecret: secret,
    origin: srv.origin,
    WebSocket: FakeWebSocket,
    now: clock.now,
    random: () => 0,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onData: () => {},
    onError: (err, fatal) => errors2.push({ message: err.message, fatal }),
  })
  finiteClient.start()
  await waitFor(() => instances.length === 1)
  instances[0].serverError() // triggers attempt 1
  await clock.advanceBy(5_000)
  await waitFor(() => instances.length === 2)
  instances[1].serverError() // triggers attempt 2
  await clock.advanceBy(5_000)
  await waitFor(() => instances.length === 3)
  instances[2].serverError() // attempt 2 exhausted -> terminal error
  await waitFor(() => finiteClient.state === 'error')
  assert.equal(errors2.at(-1).fatal, true)
  await clock.advanceBy(60_000)
  assert.equal(instances.length, 3)
  await finiteClient.close()
})
