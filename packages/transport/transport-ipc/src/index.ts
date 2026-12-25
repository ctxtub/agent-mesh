/** 控制 socket 上的 IPC 服务端：operator 与宿主连接器的认证、命令分发和取消。 */
import { chmodSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import type { Host } from '@agent-mesh/host'
import { definePlugin, onClose, type Port, port, usePort } from '@agent-mesh/host'
import type { Scope } from '@agent-mesh/host/scopes'
import { RpcPeer } from '@agent-mesh/infra/ipc'
import { equal, uid } from '@agent-mesh/kernel/crypto'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import type {} from '@agent-mesh/tasks'

type Loose = Record<string, any>
type Auth = { role: 'operator' } | { role: 'host'; id: string }

/** 控制 socket 的路径。 */
export const $controlSocket: Port<string> = port('control-socket')
/** 本机 operator 凭据。 */
export const $operatorToken: Port<string> = port('operator-token')

const OPERATOR: Scope = { id: 'operator', operator: true, deliveryMode: 'manual-inbox' }

/** 一个已连接的调用方：先 hello 认证，再发命令；断开时取消它的全部在途命令。 */
class Connection {
  #auth?: Auth
  readonly #running = new Map<string, AbortController>()
  constructor(
    private readonly host: Host,
    private readonly adminToken: string,
  ) {}

  request(method: string, params: Loose, id?: string): unknown {
    if (method === 'hello') return this.#hello(params)
    const auth = this.#auth
    if (!auth) throw new MeshError(-32050, 'Authentication required')
    switch (method) {
      case 'ping':
        return {}
      case 'cancel': {
        const target = (params.id ?? id) as string | undefined
        if (target) this.#running.get(target)?.abort()
        return {}
      }
      case 'command':
        ensure(auth.role === 'operator', 'Host must use host.command', -32004)
        return this.#run(OPERATOR, params, id)
      case 'host.command':
        if (auth.role !== 'host') throw new MeshError(-32004, 'Host bridge authentication required')
        return this.#run(this.host.ctx.meshSessions.hostScope(auth.id, params), params, id)
      default:
        throw new MeshError(-32601, 'Unknown IPC method')
    }
  }
  close(): void {
    for (const controller of this.#running.values()) controller.abort()
    this.#running.clear()
  }

  async #run(scope: Scope, params: Loose, id: string = uid()): Promise<unknown> {
    const controller = new AbortController()
    this.#running.set(id, controller)
    try {
      return await this.host.command(scope, params.method, params.args ?? {}, controller.signal)
    } finally {
      if (this.#running.get(id) === controller) this.#running.delete(id)
    }
  }

  #hello(params: Loose): Loose {
    ensure(!this.#auth, 'Already authenticated')
    const { config, identities, node } = this.host
    const identity = { nodeId: node.nodeId, apiVersion: 'mesh.command/2' }
    if (params.role === 'operator') {
      ensure(equal(params.token, this.adminToken), 'Invalid operator credential', -32050)
      this.#auth = { role: 'operator' }
      return identity
    }
    if (params.role !== 'host') throw new MeshError(-32050, 'Authentication required')
    const connector = identities?.connectors.get(params.id)
    ensure(connector && equal(connector.token, params.token), 'Invalid host connector credential', -32050)
    this.#auth = { role: 'host', id: params.id }
    return { ...identity, agents: Object.fromEntries(connector!.agents.map((agent) => [agent, { shellExec: config.agents[agent]?.shellExec === true }])) }
  }
}

class IpcServer {
  readonly #connections = new Set<RpcPeer>()
  readonly #operations = new Set<Promise<unknown>>()
  readonly #server: Server

  constructor(
    host: Host,
    private readonly socket: string,
    adminToken: string,
  ) {
    this.#server = createServer((stream) => {
      const connection = new Connection(host, adminToken)
      const peer = new RpcPeer(stream, (method, params, _peer, id) => this.#track(() => connection.request(method, params, id)))
      this.#connections.add(peer)
      peer.once('close', () => {
        this.#connections.delete(peer)
        connection.close()
      })
    })
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(this.socket, () => {
        chmodSync(this.socket, 0o600)
        resolve()
      })
    })
  }
  /** 断开全部连接并等在途命令结束。 */
  async close(): Promise<void> {
    for (const peer of this.#connections) peer.close()
    await Promise.allSettled([...this.#operations])
    if (this.#server.listening) await new Promise<void>((resolve) => void this.#server.close(() => resolve()))
  }

  #track(run: () => unknown): Promise<unknown> {
    const operation = Promise.resolve().then(run)
    this.#operations.add(operation)
    operation.finally(() => this.#operations.delete(operation)).catch(() => {})
    return operation
  }
}

/** 排在清单最前：先于 HTTP 监听，关闭时最后断开，停机期间本机命令仍能收到结果。 */
export default definePlugin({
  name: 'mesh-transport-ipc',
  apply(ctx) {
    const socket = usePort(ctx, $controlSocket)
    const token = usePort(ctx, $operatorToken)
    if (!socket || !token) throw new Error('Control socket and operator token are required')
    const server = new IpcServer(ctx.mesh, socket, token)
    onClose(ctx, () => server.close())
    ctx.on('mesh/listen', () => server.start())
  },
})
