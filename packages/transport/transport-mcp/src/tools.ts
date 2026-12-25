/**
 * stdio 和公网入口共用的一层：清单、使用说明和调用。
 * 清单由守护按会话给出，这里只校验参数，再把命令交给守护。它不启动守护，也不拥有任务。
 */
import { commandRequestTimeout, type ToolDefinition, validateToolArgs } from '@agent-mesh/contracts/commands'
import { ensure, MeshError, object, reasonOf } from '@agent-mesh/kernel/errors'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'

type Loose = Record<string, any>

/** 以宿主身份执行一条守护命令，由命令行实现。 */
export type MeshCommand = (method: string, args?: Loose, timeoutMs?: number, signal?: AbortSignal) => Promise<any>

interface Session {
  tools: ToolDefinition[]
  instructions?: string
}

export const rpcError = (error: unknown) => ({ code: error instanceof MeshError ? error.code : -32603, message: reasonOf(error) })

/** 命令失败写成给模型看的文字，带上错误类别和附加信息。 */
function failure(error: unknown) {
  const { reason, metadata } = (error ?? {}) as Loose
  const details = object(metadata) ? Object.entries(metadata).map(([key, value]) => `${key}=${value}`) : []
  const tag = reason === 'PEER_UNREACHABLE' || details.length ? `\n${[`[${reason ?? 'reason'}]`, ...details].join(' ')}` : ''
  return { isError: true, content: [{ type: 'text', text: reasonOf(error) + tag }] }
}

export class MeshTools {
  readonly #command: MeshCommand
  #session: Session | undefined
  #loading: Promise<Session> | undefined

  constructor(command: MeshCommand) {
    this.#command = command
  }

  /** 每次都向守护要最新的一份；守护正在重启时用上一份。 */
  #load(): Promise<Session> {
    this.#loading ??= this.#fetch().finally(() => {
      this.#loading = undefined
    })
    return this.#loading
  }

  async #fetch(): Promise<Session> {
    try {
      const { tools, instructions } = await this.#command('session.info')
      ensure(Array.isArray(tools), 'The Agent Mesh daemon is older than this command; restart the daemon', -32004)
      this.#session = { tools, instructions }
    } catch (error) {
      if (!this.#session) throw error
    }
    return this.#session
  }

  async handle(method: string, params: Loose | undefined, signal: AbortSignal): Promise<unknown> {
    if (method === 'ping') return {}
    if (method === 'initialize') {
      const { instructions } = await this.#load()
      return {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-mesh', version: PRODUCT_VERSION },
        ...(instructions ? { instructions } : {}),
      }
    }
    if (method === 'tools/list') return { tools: (await this.#load()).tools.map(({ method: _command, ...tool }) => tool) }
    if (method === 'tools/call') return this.#call(params, signal)
    throw new MeshError(-32601, 'Method not found')
  }

  /** 没开通的工具不在清单里，和不存在的一样拒绝。 */
  async #call(params: Loose | undefined, signal: AbortSignal): Promise<unknown> {
    const { tools } = await this.#load()
    const tool = tools.find(({ name }) => name === params?.name)
    if (!tool) throw new MeshError(-32602, 'Unknown tool')
    try {
      const args = validateToolArgs(tool, params?.arguments ?? {}) as Loose
      const value = await this.#command(tool.method, args, commandRequestTimeout(tool.method, args), signal)
      return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
    } catch (error) {
      return failure(signal.aborted ? signal.reason : error)
    }
  }
}
