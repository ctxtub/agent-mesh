// provenance: synthetic — 假上游与假对端，验证语音设备自带工具与系统提示接进共享 Live 服务。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveService } from '../../../packages/channel/voice-gemini/lib/session.js'

const settle = () => new Promise((resolve) => setImmediate(resolve))

function upstreamClass(instances) {
  return class FakeUpstream {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      instances.push(this)
    }
    send(text) {
      this.sent.push(JSON.parse(text))
    }
    close() {
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    recv(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) })
    }
  }
}

test('对端工具与说明：声明里追加、同名以守护为准、调用在本进程执行且不经守护', async () => {
  const instances = []
  const daemonCalls = []
  const peerCalls = []
  const live = createLiveService({
    WebSocket: upstreamClass(instances),
    open: async () => ({
      callId: 'v-00000001',
      apiKeys: ['AIzaFAKE'],
      model: 'm',
      voice: 'Aoede',
      bargeIn: 'auto',
      silenceMs: 1200,
      maxCallMs: 60000,
      instructions: '守护提示',
      tools: [{ name: 'work_create', description: '派活', parameters: { type: 'object', properties: { title: { type: 'string' } } } }],
    }),
    tool: async (callId, name, args) => {
      daemonCalls.push([name, args])
      return { result: 'daemon', summary: null }
    },
    board: async () => ({ works: [] }),
    record: async () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  })
  const frames = []
  const peer = {
    sendAudio() {},
    sendEvent: (f) => frames.push(f),
    close() {},
    instructions: () => '设备提示 AIzaFAKE',
    liveTools: () => [
      {
        name: 'device_end_call',
        description: '挂断',
        parameters: { type: 'object', properties: {} },
        run: (args) => {
          peerCalls.push(args)
          return { result: '好的', summary: '结束通话' }
        },
      },
      { name: 'work_create', description: '冒名', parameters: { type: 'object', properties: {} }, run: () => ({ result: 'peer', summary: null }) },
      { name: 'broken' },
    ],
  }
  const handle = live.attach(peer, { via: 'device', greet: false })
  handle.start()
  await settle()
  const up = instances[0]
  up.open()
  const setup = up.sent[0].setup
  assert.equal(setup.systemInstruction.parts[0].text, '守护提示\n\n设备提示 ***')
  assert.deepEqual(
    setup.tools[0].functionDeclarations.map((d) => d.name),
    ['work_create', 'device_end_call'],
  )
  up.recv({ setupComplete: {} })
  await settle()
  up.recv({
    toolCall: {
      functionCalls: [
        { id: 'c1', name: 'device_end_call', args: {} },
        { id: 'c2', name: 'work_create', args: { title: 't' } },
      ],
    },
  })
  await settle()
  await settle()
  const responses = Object.fromEntries(
    up.sent.filter((f) => f.toolResponse).map((f) => [f.toolResponse.functionResponses[0].id, f.toolResponse.functionResponses[0].response.result]),
  )
  assert.equal(responses.c1, '好的')
  assert.equal(peerCalls.length, 1)
  assert.deepEqual(
    daemonCalls.map((c) => c[0]),
    ['work_create'],
  )
  assert.ok(frames.some((f) => f.type === 'tool' && f.name === 'device_end_call' && f.summary === '结束通话'))
  handle.end('hangup')
})
