// provenance: synthetic — 假飞书开放平台与假长连接：令牌、机器人信息、收发消息；其余路径由用例自己应答。
import { createServer } from 'node:http'
import { encodeFrame, FRAME_METHOD_DATA } from '../../packages/channel/channel-feishu/lib/frame.js'

export const APP_ID = 'cli_inbound_test'
export const APP_SECRET = 'feishu-inbound-secret-xyz987'
export const TENANT_TOKEN = 't-g104tenanttokensecretabcdef'
export const BOT_OPEN_ID = 'ou_bot_self_001'
export const OWNER_OPEN_ID = 'ou_owner_alice_001'
export const STRANGER_OPEN_ID = 'ou_stranger_bob_002'

export function createFakeWebSocketClass() {
  const instances = []

  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.binaryType = 'blob'
      this.sent = []
      this._listeners = new Map()
      instances.push(this)
      queueMicrotask(() => {
        if (this.readyState === 0) {
          this.readyState = 1
          this._emit('open', {})
        }
      })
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
      if (this.readyState === 3) return
      this.readyState = 3
      this._emit('close', {})
    }

    pushEvent(eventObj, seqId = 1n) {
      const payload = Buffer.from(JSON.stringify(eventObj), 'utf8')
      this._emit('message', {
        data: encodeFrame({
          SeqID: seqId,
          LogID: seqId,
          service: 1001,
          method: FRAME_METHOD_DATA,
          headers: [
            { key: 'type', value: 'event' },
            { key: 'message_id', value: `ws-frame-${seqId}` },
            { key: 'sum', value: '1' },
            { key: 'seq', value: '0' },
          ],
          payload,
        }),
      })
    }
  }

  return { FakeWebSocket, instances }
}

export function makeMessageEvent({
  messageId,
  chatId = 'oc_chat_1',
  chatType = 'p2p',
  openId = OWNER_OPEN_ID,
  messageType = 'text',
  content = JSON.stringify({ text: '你好' }),
  mentions = [],
  parentId,
  createTime,
}) {
  return {
    schema: '2.0',
    header: {
      event_id: `ev_${messageId}`,
      event_type: 'im.message.receive_v1',
      app_id: APP_ID,
    },
    event: {
      sender: {
        sender_id: { open_id: openId },
        sender_type: 'user',
      },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: messageType,
        content,
        mentions,
        ...(createTime === undefined ? {} : { create_time: String(createTime) }),
        ...(parentId ? { parent_id: parentId } : {}),
      },
    },
  }
}

export async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

export async function createMockFeishuServer(overrides = {}) {
  const calls = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const rawBody = raw.toString('utf8')
    let body = null
    if (rawBody) {
      try {
        body = JSON.parse(rawBody)
      } catch {
        body = rawBody
      }
    }
    const entry = { method: req.method, url: req.url, headers: req.headers, body, raw }
    calls.push(entry)

    if (overrides.handle && (await overrides.handle(entry, res))) return

    if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: TENANT_TOKEN, expire: 7200 }))
      return
    }
    if (req.url === '/open-apis/bot/v3/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'ok', bot: { open_id: BOT_OPEN_ID, app_name: 'MeshBot' } }))
      return
    }
    if (req.url === '/callback/ws/endpoint') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            URL: 'wss://ws.feishu.local/ws/v2?service_id=1001',
            ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 },
          },
        }),
      )
      return
    }
    if (req.url?.startsWith('/open-apis/im/v1/messages/') && req.url.endsWith('/reply')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_reply_1' } }))
      return
    }
    if (req.url === '/open-apis/im/v1/messages?receive_id_type=chat_id') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_send_1' } }))
      return
    }
    // 处理中的表情，形状见 https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
    const reaction = /\/im\/v1\/messages\/([^/]+)\/reactions/.exec(req.url ?? '')
    if (reaction) {
      const data = req.method === 'GET' ? { items: [], has_more: false } : { reaction_id: `r_${reaction[1]}` }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'success', data }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: 404, msg: 'not found' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}

export const mdOf = (call) => JSON.parse(call.body.content).zh_cn.content[0][0].text
