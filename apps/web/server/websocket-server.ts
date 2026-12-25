// 控制台的 RFC 6455 子集。Host、Origin 与路径由调用方检查，不协商扩展或压缩。
// 默认只收文本帧（二进制帧以 1003 关闭）；语音设备这类连接以 binary:true 接管，二进制消息以 (Buffer, true) 交出。

import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export function rejectUpgrade(socket: Duplex, status: 400 | 403 | 404 | 503) {
  const reason = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 503: 'Service Unavailable' }[status]
  socket.on('error', () => socket.destroy())
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
}

function pack(op: number, payload: Buffer) {
  const n = payload.length
  const head = Buffer.alloc(n < 126 ? 2 : n <= 65535 ? 4 : 10)
  head[0] = 0x80 | op
  head[1] = n < 126 ? n : n <= 65535 ? 126 : 127
  if (head.length === 4) head.writeUInt16BE(n, 2)
  if (head.length === 10) head.writeBigUInt64BE(BigInt(n), 2)
  return Buffer.concat([head, payload])
}

class TextSocket extends EventEmitter {
  readyState = 1
  // 最大头为 2 + 8 + 4 字节。逐段填充，避免 TCP 碎片造成重复拼接和无界缓存。
  private header = Buffer.alloc(14)
  private have = 0
  private need = 2
  private payload?: Buffer
  private used = 0
  private fragmented = false
  private message = Buffer.alloc(0)
  private size = 0
  private messageBinary = false
  constructor(
    private socket: Duplex,
    private limit: number,
    private binary = false,
  ) {
    super()
    socket.on('data', (data: Buffer) => this.feed(data))
    socket.on('end', () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      this.readyState = 3
      this.emit('close')
    })
  }
  private write(op: number, payload: Buffer) {
    if (this.readyState !== 1) return
    if (this.socket.writableLength > this.limit * 2) {
      this.socket.destroy()
      return
    }
    this.socket.write(pack(op, payload))
  }
  get bufferedAmount() {
    return this.socket.writableLength
  }
  /** 字符串发文本帧；Buffer 只在 binary 模式下发二进制帧。 */
  send(data: string | Buffer) {
    if (typeof data === 'string') return this.write(1, Buffer.from(data))
    if (!this.binary) throw new TypeError('binary frames are not enabled on this socket')
    this.write(2, data)
  }
  close(code = 1000, reason = '') {
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code)
    payload.write(reason, 2)
    this.finish(payload)
  }
  private finish(payload: Buffer) {
    if (this.readyState !== 1) return
    this.readyState = 2
    this.socket.end(pack(8, payload), () => this.socket.destroy())
  }
  feed(data: Buffer) {
    let pos = 0
    while (pos < data.length && this.readyState === 1) {
      const h = this.header
      if (!this.payload) {
        const n = data.copy(h, this.have, pos, pos + Math.min(this.need - this.have, data.length - pos))
        this.have += n
        pos += n
        if (this.have < this.need) return
        const tag = h[1] & 127,
          op = h[0] & 15,
          fin = !!(h[0] & 128)
        if (this.need === 2) {
          if (h[0] & 0x70 || !(h[1] & 128) || ![0, 1, 2, 8, 9, 10].includes(op)) return this.close(1002)
          if (op >= 8 && (!fin || tag > 125)) return this.close(1002)
          if (op === 2 && !this.binary) return this.close(1003)
          if (op < 8 && (op === 0) !== this.fragmented) return this.close(1002)
          this.need = 6 + (tag === 126 ? 2 : tag === 127 ? 8 : 0)
          continue
        }
        const len = tag === 126 ? h.readUInt16BE(2) : tag === 127 ? Number(h.readBigUInt64BE(2)) : tag
        if ((tag === 126 && len < 126) || (tag === 127 && (len <= 65535 || h[2] & 128))) return this.close(1002)
        if (op < 8 && this.size + len > this.limit) return this.close(1009)
        this.payload = Buffer.alloc(len)
        this.used = 0
      }
      const body = this.payload
      const n = data.copy(body, this.used, pos, pos + Math.min(body.length - this.used, data.length - pos))
      this.used += n
      pos += n
      if (this.used < body.length) return
      for (let i = 0; i < body.length; i++) body[i] ^= h[this.need - 4 + (i % 4)]
      this.have = 0
      this.need = 2
      this.payload = undefined
      const op = h[0] & 15
      if (op === 8) {
        if (body.length === 1) return this.close(1002)
        if (body.length >= 2) {
          const code = body.readUInt16BE()
          if (code < 1000 || [1004, 1005, 1006].includes(code) || (code > 1014 && code < 3000) || code >= 5000) return this.close(1002)
          if (!isUtf8(body.subarray(2))) return this.close(1007)
        }
        return this.finish(body)
      }
      if (op === 9) {
        this.write(10, body)
        continue
      }
      if (op === 10) continue
      if (op !== 0) this.messageBinary = op === 2
      this.fragmented = !(h[0] & 128)
      if (this.fragmented || this.size) {
        if (!this.message.length) this.message = Buffer.alloc(this.limit)
        this.size += body.copy(this.message, this.size)
        if (this.fragmented) continue
      }
      const text = this.size ? this.message.subarray(0, this.size) : body
      this.size = 0
      if (this.messageBinary) {
        this.emit('message', Buffer.from(text), true)
        continue
      }
      if (!isUtf8(text)) return this.close(1007)
      this.emit('message', text.toString('utf8'))
    }
  }
}

export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  limit: number,
  attach: (ws: TextSocket) => void,
  { binary = false }: { binary?: boolean } = {},
) {
  const key = req.headers['sec-websocket-key']
  if (
    req.method !== 'GET' ||
    req.httpVersion !== '1.1' ||
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    !req.headers.connection
      ?.toLowerCase()
      .split(',')
      .some((t) => t.trim() === 'upgrade') ||
    req.headers['sec-websocket-version'] !== '13' ||
    !key ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
    Buffer.from(key, 'base64').toString('base64') !== key
  )
    return rejectUpgrade(socket, 400)
  const accept = createHash('sha1')
    .update(key + GUID)
    .digest('base64')
  const tcp = socket as Duplex & { setNoDelay?: (noDelay?: boolean) => unknown; setTimeout?: (timeout: number) => unknown }
  tcp.setNoDelay?.(true)
  tcp.setTimeout?.(0)
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  const ws = new TextSocket(socket, limit, binary)
  attach(ws)
  if (head.length) ws.feed(head)
}
