// provenance: synthetic — RFC 6455 示例握手，假套接字、假 Gemini、隔离的 operator IPC。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'
import test from 'node:test'
import { WebConsole } from '../../../apps/web/lib/index.js'
import { acceptWebSocket } from '../../../apps/web/lib/websocket-server.js'
import { createVoiceBridge } from '../../../packages/channel/voice-gemini/lib/bridge.js'
import { node, until } from '../../helpers.mjs'

const request = {
  httpVersion: '1.1',
  method: 'GET',
  url: '/ws/voice',
  headers: { connection: 'keep-alive, Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
}
class Socket extends Duplex {
  writes = []
  noDelayCalls = []
  timeoutCalls = []
  setNoDelay(v) {
    this.noDelayCalls.push(v)
    return this
  }
  setTimeout(v) {
    this.timeoutCalls.push(v)
    return this
  }
  _read() {}
  _write(data, _, done) {
    this.writes.push(Buffer.from(data))
    done()
  }
}
function frame(op, raw = '', fin = true) {
  const data = Buffer.from(raw),
    n = data.length
  const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10)
  head[0] = (fin ? 128 : 0) | op
  head[1] = 128 | (n < 126 ? n : n < 65536 ? 126 : 127)
  if (head.length === 4) head.writeUInt16BE(n, 2)
  if (head.length === 10) head.writeBigUInt64BE(BigInt(n), 2)
  const mask = Buffer.from('1234')
  for (let i = 0; i < n; i++) data[i] ^= mask[i % 4]
  return Buffer.concat([head, mask, data])
}
function open(head = Buffer.alloc(0), limit = 1 << 20) {
  const socket = new Socket(),
    messages = []
  acceptWebSocket(request, socket, head, limit, (ws) => ws.on('message', (s) => messages.push(s)))
  return { socket, messages, feed: (data) => socket.emit('data', data) }
}
test('RFC 握手、head、TCP 拆包、跨帧 UTF-8、交错 ping/pong、16/64 位长度和 close', () => {
  const { socket, messages, feed } = open(frame(1, 'first'))
  assert.deepEqual(socket.noDelayCalls, [true])
  assert.deepEqual(socket.timeoutCalls, [0])
  assert.match(socket.writes[0].toString(), /^HTTP\/1\.1 101 .*[\s\S]*Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/)
  const data = Buffer.from('你好')
  for (const b of Buffer.concat([frame(1, data.subarray(0, 1), false), frame(9, 'p'), frame(0, data.subarray(1)), frame(10)])) feed(Buffer.of(b))
  assert.deepEqual(messages, ['first', '你好'])
  assert.deepEqual(socket.writes[1], Buffer.of(138, 1, 112))
  for (const n of [126, 65536, 1 << 20]) {
    feed(frame(1, 'a'.repeat(n)))
    assert.equal(messages.at(-1).length, n)
  }
  feed(frame(8, Buffer.of(3, 232)))
  assert.deepEqual(socket.writes.at(-1), Buffer.of(136, 2, 3, 232))
})
test('握手字段、客户端掩码、非法分片和控制帧、编码、单帧与累计上限', () => {
  for (const patch of [{ 'sec-websocket-version': '12' }, { 'sec-websocket-key': 'x' }, { connection: 'close' }, { upgrade: 'other' }]) {
    const socket = new Socket()
    acceptWebSocket({ ...request, headers: { ...request.headers, ...patch } }, socket, Buffer.alloc(0), 32, () => assert.fail())
    assert.match(socket.writes[0].toString(), /^HTTP\/1\.1 400/)
  }
  for (const [frames, code] of [
    [[Buffer.of(129, 0)], 1002],
    [[frame(0, 'x')], 1002],
    [[frame(1, 'a', false), frame(1, 'x')], 1002],
    [[frame(9, 'a', false)], 1002],
    [[frame(2)], 1003],
    [[frame(1, Buffer.of(255))], 1007],
    [[frame(8, Buffer.of(3))], 1002],
    [[frame(8, Buffer.of(3, 237))], 1002],
    [[frame(1, 'x'.repeat(33))], 1009],
    [[frame(1, 'a'.repeat(32), false), frame(0, 'x')], 1009],
  ]) {
    const { socket, feed, messages } = open(undefined, 32)
    frames.forEach(feed)
    assert.deepEqual(messages, [])
    assert.equal(socket.writes.at(-1).readUInt16BE(2), code)
  }
})
test('binary 模式：二进制帧以 Buffer 交出、分片拼接、发 Buffer 用 op 2；默认模式发 Buffer 报错', () => {
  const socket = new Socket(),
    got = []
  let server
  acceptWebSocket(
    request,
    socket,
    Buffer.alloc(0),
    64,
    (ws) => {
      server = ws
      ws.on('message', (m, bin) => got.push([m, bin === true]))
    },
    { binary: true },
  )
  socket.emit('data', frame(2, Buffer.of(0, 0, 0, 1, 7)))
  socket.emit('data', Buffer.concat([frame(2, Buffer.of(1, 2), false), frame(9, 'p'), frame(0, Buffer.of(3))]))
  socket.emit('data', frame(1, 'text'))
  assert.deepEqual(
    got.map(([m, b]) => [Buffer.isBuffer(m) ? [...m] : m, b]),
    [
      [[0, 0, 0, 1, 7], true],
      [[1, 2, 3], true],
      ['text', false],
    ],
  )
  server.send(Buffer.of(9, 9))
  assert.equal(typeof server.bufferedAmount, 'number')
  assert.deepEqual(socket.writes.at(-1), Buffer.of(130, 2, 9, 9))
  const plain = new Socket()
  acceptWebSocket(request, plain, Buffer.alloc(0), 64, (ws) => assert.throws(() => ws.send(Buffer.of(1)), /binary/))
})
test('控制台 upgrade 必须匹配路径、回环 Host 和同源 Origin，其他路径 404，拒绝跨站', async (t) => {
  const mesh = await node(t)
  const web = await new WebConsole({ config: mesh.config, port: 0, socket: mesh.socket }).start()
  t.after(() => web.close())
  await until(() => web.peer)
  const { host, origin } = new URL(web.url)
  for (const [url, headers, status] of [
    ['/other', {}, 404],
    ['/ws/voice', { host: 'bad' }, 403],
    ['/ws/voice', { origin: undefined }, 403],
    ['/ws/voice', { origin: 'https://evil.example' }, 403],
    ['/ws/voice', { 'sec-fetch-site': 'cross-site' }, 403],
    ['/ws/voice', {}, 101],
  ]) {
    const socket = new Socket()
    web.server.emit('upgrade', { ...request, url, headers: { ...request.headers, host, origin, ...headers } }, socket, frame(1, '{"type":"ping"}'))
    assert.ok(socket.writes[0].toString().startsWith('HTTP/1.1 ' + status))
    if (status === 101) {
      assert.deepEqual(JSON.parse(socket.writes[1].subarray(2)), { type: 'pong' })
      socket.emit('data', frame(1, '{"type":"hangup"}'))
    }
  }
})
test('语音桥按 callId 走 operator IPC，工具立即应答，音频不发往守护，密钥不回浏览器', async () => {
  const calls = [],
    frames = [],
    key = 'synthetic-live-abcdef'
  let up
  class Upstream {
    sent = []
    constructor(url) {
      up = this
      assert.ok(url.endsWith(key))
      this.readyState = 1
    }
    send(s) {
      this.sent.push(JSON.parse(s))
    }
    close() {
      this.readyState = 3
    }
    recv(data) {
      this.onmessage({ data: JSON.stringify(data) })
    }
  }
  const peer = {
    async request(kind, { method, args }) {
      assert.equal(kind, 'command')
      calls.push({ method, args })
      if (method === 'assistant.voice.open')
        return { apiKeys: [key], callId: 'v-12345678', model: 'm', voice: 'Puck', silenceMs: 1200, maxCallMs: 1800000, tools: [], instructions: '你好' }
      assert.equal(args.callId, 'v-12345678')
      if (method === 'assistant.voice.board') return { works: [] }
      if (method === 'assistant.voice.tool') return { result: { ok: true }, summary: '查看任务清单' }
      if (method === 'assistant.voice.record') return { ok: true }
      assert.fail()
    },
  }
  const logs = []
  const origInfo = console.info
  console.info = (line) => {
    try {
      logs.push(JSON.parse(String(line)))
    } catch {}
  }
  const bridge = createVoiceBridge(() => peer, Upstream)
  const browser = Object.assign(new EventEmitter(), { send: (s) => frames.push(JSON.parse(s)), close: () => {}, readyState: 1 })
  const send = (msg) => browser.emit('message', JSON.stringify(msg))
  try {
    bridge.attach(browser)
    send({ type: 'start' })
    await until(() => up?.onopen)
    up.onopen()
    up.recv({ setupComplete: {} })
    await until(() => frames.some((f) => f.type === 'ready'))
    send({ type: 'duplex', device: 'desktop', duplex: 'half' })
    send({ type: 'audio', data: 'QUJD' })
    up.recv({
      inputTranscription: { text: '查任务' },
      serverContent: { modelTurn: { parts: [{ inlineData: { data: 'DOWN_PCM_DATA' } }] } },
      toolCall: { functionCalls: [{ id: '1', name: 'work_list', args: {} }] },
    })
    await until(() => up.sent.some((f) => f.toolResponse))
    send({ type: 'hangup', underruns: 2, maxGapMs: 480 })
    await bridge.dispose()
  } finally {
    console.info = origInfo
  }
  assert.deepEqual(
    calls.map((c) => c.method.split('.').at(-1)),
    ['open', 'board', 'tool', 'board', 'record'],
  )
  assert.deepEqual(calls[2].args, { callId: 'v-12345678', name: 'work_list', args: {} })
  assert.equal(calls.at(-1).args.turns[0].text, '查任务')
  assert.ok(!JSON.stringify({ calls, frames }).includes(key))
  assert.ok(!JSON.stringify(calls).includes('QUJD'))
  assert.equal(up.readyState, 3)
  const endedLog = logs.find((e) => e.event === 'voice_call_ended')
  assert.ok(endedLog, 'bridge 透传 voice_call_ended 日志')
  assert.equal(endedLog.callId, 'v-12345678')
  assert.equal(endedLog.reason, 'hangup')
  assert.equal(endedLog.upFrames, 1)
  assert.equal(endedLog.device, 'desktop')
  assert.equal(endedLog.duplex, 'half')
  assert.equal(endedLog.underruns, 2)
  assert.equal(endedLog.maxGapMs, 480)
  assert.equal(typeof endedLog.seconds, 'number')
  assert.equal(typeof endedLog.echoTurns, 'number')
  const allLogsText = JSON.stringify(logs)
  assert.equal(allLogsText.includes('QUJD'), false)
  assert.equal(allLogsText.includes('DOWN_PCM_DATA'), false)
  assert.equal(allLogsText.includes('查任务'), false)
  assert.equal(allLogsText.includes(key), false)
})
