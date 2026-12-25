/** 助理模块对外的服务：控制台命令入口，以及助理、语音、渠道的启动顺序。 */

import type {} from '@agent-mesh/automation'
import type { AssistantMethod } from '@agent-mesh/contracts/assistant-commands'
import type { CommandCall, Context } from '@agent-mesh/host'
import { writeDiagnostic } from '@agent-mesh/infra/diagnostics'
import { ensure, integer, MeshError, str } from '@agent-mesh/kernel/errors'
import type { AssistantParts } from './assembly.ts'
import { readFilePiece } from './io/files.ts'
import { findFile } from './view.ts'

type Loose = Record<string, any>

/** 只读刷新、分块上传和读取附件不记审计，否则会淹没真正的错误。 */
const UNAUDITED: ReadonlySet<string> = new Set<AssistantMethod>(['assistant.view', 'assistant.upload', 'assistant.file', 'assistant.voice.board'])

/** 助理停用但配了渠道时，只有 channels 有值。 */
export class AssistantFacade {
  readonly assistant: AssistantParts['assistant']
  readonly voice: AssistantParts['voice']
  readonly settings: AssistantParts['settings']
  readonly uploads: AssistantParts['uploads']
  readonly channels: AssistantParts['channels']
  readonly #ctx: Context

  constructor(ctx: Context, parts: AssistantParts) {
    this.#ctx = ctx
    this.assistant = parts.assistant
    this.voice = parts.voice
    this.settings = parts.settings
    this.uploads = parts.uploads
    this.channels = parts.channels
  }

  start(): void {
    this.assistant?.start()
    this.voice?.start()
    this.channels?.start()
  }
  /** 渠道在装配时已登记关闭，排在这之后。 */
  async close(): Promise<void> {
    this.voice?.close()
    await this.assistant?.close()
  }

  async command({ method, args, fromPeer }: Pick<CommandCall, 'method' | 'args' | 'fromPeer'>): Promise<unknown> {
    const { config, store } = this.#ctx.mesh
    // 只记录调用元数据，不能序列化参数和应答：里面有对话正文和语音密钥。
    if (!UNAUDITED.has(method)) writeDiagnostic(store, { kind: 'assistant.command', method, by: 'operator', at: new Date().toISOString() })
    const { assistant, voice } = this
    if (!assistant) throw new MeshError(-32004, 'Assistant disabled')
    switch (method as AssistantMethod) {
      case 'assistant.turn':
        // 只取纯文本和上传编号，不允许通过额外字段冒充渠道消息。
        return assistant.turn({ text: args.attachments !== undefined && args.text === '' ? '' : str(args.text, 'text'), attachments: args.attachments })
      case 'assistant.turn.stop':
        return assistant.stopTurn(str(args.turnId, 'turnId', 128))
      case 'assistant.upload':
        return this.uploads!.chunk(args)
      case 'assistant.file':
        return readFilePiece(
          config.stateDir,
          findFile(assistant, str(args.turnId, 'turnId', 128), str(args.fileId, 'fileId', 128)),
          integer(args.offset, 0, 0, Number.MAX_SAFE_INTEGER),
        )
      case 'assistant.view':
        return this.#view(args, fromPeer)
      case 'assistant.voice.open':
      case 'assistant.voice.board':
      case 'assistant.voice.tool':
      case 'assistant.voice.record':
        if (!voice) throw new MeshError(-32004, 'Voice disabled')
        return voice.command(method, args, 'operator')
      case 'assistant.work.stop':
        return assistant.ledger.stop(str(args.workId, 'workId'))
      case 'assistant.settings':
        await assistant.ready
        return this.settings!.change(args)
      case 'assistant.memo': {
        const { kind, ...input } = args
        ensure(kind === 'todo' || kind === 'note', '无效的类型')
        return assistant.memo.edit(kind, input)
      }
      case 'assistant.schedule':
        return this.#ctx.meshAutomation.edit(args, this.#ctx.mesh.node.operator)
      case 'assistant.answer':
        return assistant.ledger.answer(args.actionId, args.answers)
    }
  }

  async #view(args: Loose, fromPeer: boolean): Promise<unknown> {
    const { voice } = this
    const assistant = this.assistant!
    await assistant.ready
    // 语音只能在主节点本机控制台用，其他节点的页面据此不显示入口。
    if (args.panel === 'options') return this.settings!.options()
    if (args.panel === 'settings')
      return { ...(await assistant.view(args)), ...this.settings!.view(), ...(voice && !fromPeer ? { voice: voice.settings() } : {}) }
    if (args.panel === undefined) return { ...(await assistant.view(args)), voiceAvailable: !fromPeer && voice?.settings().enabled === true }
    return assistant.view(args)
  }
}
