/**
 * 私有 Unix socket 上有界的双向 JSON-RPC 2.0（非 A2A 传输）。
 * 边界：按行分帧、请求/应答 id 关联、超时与断线清理；不感知任何业务方法语义。
 *
 * 约定：
 * 1. 按行分帧：'\n' 分隔；接收缓冲超过 4194304 字节即 destroy socket
 *    （Error('IPC frame too large')）。
 * 2. 发送单帧 ≤ 4194304 字节（'IPC frame too large'，-32602）；socket 写积压
 *    ≥ 8388608 字节（8 MiB 背压）抛 MeshError(-32050,'IPC consumer too slow')。
 * 3. 断线：全部 pending 以 MeshError(-32050,'IPC disconnected','CONNECTION_LOST')
 *    拒绝，随后 emit 'close'。
 * 4. 请求超时：默认 60000 ms；null 表示随执行生命周期不设传输层超时；超时拒绝
 *    MeshError(-32050,'IPC request timed out','TIMEOUT')，定时器 unref。
 * 5. 入站 handler 异常：MeshError 经 json() 透传，取消（AbortError）回
 *    MeshError(-32050,'IPC request cancelled','CANCELLED')，其余映射
 *    {code:-32603,message:'Internal IPC error'}；应答错误映射回
 *    MeshError(code,message,reason ?? data[0].reason)。连错误应答也发不出去时断开这条连接。
 */
import { EventEmitter } from 'node:events'
import { createConnection, type Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError, object } from '@agent-mesh/kernel/errors'

/** JSON-RPC 2.0 线帧：请求/应答/通知的并集形状，字段按帧角色取用。 */
interface RpcFrame {
  jsonrpc: '2.0'
  id?: string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string; reason?: string; data?: { reason?: string; metadata?: Record<string, string> }[] }
}

/** 入站方法处理器：返回值作为应答 result；抛错按不变量 5 映射为 error 帧。 */
export type RpcHandler = (method: string, params: Record<string, unknown>, peer: RpcPeer, id?: string) => unknown

/** 入站方法抛出的错误 → 应答。停机和调用方取消不是故障；其余意外把原因写到 stderr，调用方只看到固定文案。 */
function replyError(method: string, e: unknown) {
  if (e instanceof MeshError) return e.json()
  if ((e as Error)?.name === 'AbortError') return new MeshError(-32050, 'IPC request cancelled', 'CANCELLED').json()
  process.stderr.write(`[ipc] internal error on ${method}: ${(e as Error)?.stack ?? String(e)}\n`)
  return { code: -32603, message: 'Internal IPC error' }
}

/** 挂起请求登记表项；timer 为 null 表示 null 超时的执行生命周期请求（观测面为冻结契约）。 */
interface Pending {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout | null
}

/** Bounded bidirectional JSON-RPC over a private Unix socket. Not an A2A transport. */
export class RpcPeer extends EventEmitter {
  readonly socket: Socket
  handler: RpcHandler
  readonly pending = new Map<string, Pending>()
  readonly inflight = new Set<string>()
  buffer = ''
  closed = false
  /** connect() 的 hello 应答（守护返回 {nodeId, apiVersion}），供上层自证/识别对端身份。 */
  hello: unknown

  constructor(
    socket: Socket,
    handler: RpcHandler = async () => {
      throw new MeshError(-32601, 'Method not found')
    },
  ) {
    super()
    this.socket = socket
    this.handler = handler
    const decoder = new StringDecoder('utf8')
    socket.on('data', (chunk) => {
      this.buffer += decoder.write(chunk)
      if (Buffer.byteLength(this.buffer) > 4194304) {
        socket.destroy(new Error('IPC frame too large'))
        return
      }
      for (;;) {
        const index = this.buffer.indexOf('\n')
        if (index < 0) break
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (line.trim()) void this.receive(line)
      }
    })
    socket.on('error', () => {})
    socket.once('close', () => {
      this.closed = true
      for (const p of this.pending.values()) {
        clearTimeout(p.timer ?? undefined)
        p.reject(new MeshError(-32050, 'IPC disconnected', 'CONNECTION_LOST'))
      }
      this.pending.clear()
      this.emit('close')
    })
  }

  send(value: RpcFrame): void {
    ensure(!this.closed, 'IPC disconnected', -32050)
    const line = `${JSON.stringify(value)}\n`
    ensure(Buffer.byteLength(line) <= 4194304, 'IPC frame too large')
    ensure(this.socket.writableLength < 8388608, 'IPC consumer too slow', -32050)
    this.socket.write(line)
  }

  async receive(line: string): Promise<void> {
    let r: RpcFrame
    try {
      const parsed: unknown = JSON.parse(line)
      ensure(object(parsed) && parsed.jsonrpc === '2.0', 'Invalid IPC frame')
      r = parsed as RpcFrame
    } catch {
      this.socket.destroy()
      return
    }
    if (r.method === undefined) {
      const p = this.pending.get(r.id as string)
      if (!p) return
      this.pending.delete(r.id as string)
      clearTimeout(p.timer ?? undefined)
      if (r.error) p.reject(new MeshError(r.error.code, r.error.message, r.error.reason ?? r.error.data?.[0]?.reason, r.error.data?.[0]?.metadata))
      else p.resolve(r.result)
      return
    }
    if (r.id === undefined) {
      try {
        await this.handler(r.method, r.params ?? {}, this, undefined)
      } catch {}
      return
    }
    if (this.inflight.has(r.id)) {
      this.socket.destroy()
      return
    }
    this.inflight.add(r.id)
    try {
      const result = await this.handler(r.method, r.params ?? {}, this, r.id)
      if (!this.closed) this.send({ jsonrpc: '2.0', id: r.id, result })
    } catch (e) {
      const error = replyError(r.method, e)
      try {
        if (!this.closed) this.send({ jsonrpc: '2.0', id: r.id, error })
      } catch {
        this.socket.destroy()
      }
    } finally {
      this.inflight.delete(r.id)
    }
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs: number | null = 60000, signal?: AbortSignal): Promise<unknown> {
    // null is reserved for the lifetime of an execution, not a transport ACK.
    ensure(timeoutMs === null || (Number.isSafeInteger(timeoutMs) && timeoutMs > 0), 'Invalid IPC timeout')
    const id = uid()
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        this.pending.delete(id)
        try {
          this.notify('cancel', { id })
        } catch {}
        reject(new MeshError(-32050, 'IPC request cancelled', 'CANCELLED'))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              cleanup()
              this.pending.delete(id)
              try {
                this.notify('cancel', { id })
              } catch {}
              reject(new MeshError(-32050, 'IPC request timed out', 'TIMEOUT'))
            }, timeoutMs)
      timer?.unref?.()
      this.pending.set(id, {
        resolve: (val) => {
          cleanup()
          resolve(val)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
        timer,
      })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        cleanup()
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  close(): void {
    this.socket.destroy()
  }
}

/**
 * 连到守护进程的 control.sock 并完成 hello 握手。
 * 副作用：建立 socket、发起一次 hello 请求（10000 ms 超时）；失败时销毁已建连接。
 */
export async function connect(socketPath: string, credentials: Record<string, unknown>, handler?: RpcHandler): Promise<RpcPeer> {
  const socket = createConnection(socketPath)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const peer = new RpcPeer(socket, handler)
  try {
    peer.hello = await peer.request('hello', credentials, 10000)
    return peer
  } catch (e) {
    peer.close()
    throw e
  }
}
