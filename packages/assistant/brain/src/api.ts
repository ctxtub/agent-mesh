import { type Port, port } from '@agent-mesh/host'
import type { Brain } from './brain.ts'
import type { BrainService } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 助理大脑：当前模型的对话引擎，以及换模型、试用和列模型。 */
    meshBrain: BrainService
  }
}

/** 大脑实现，测试注入；生产按配置启动 DSH。 */
export const $assistantBrain: Port<Brain> = port('assistant-brain')

export type { Brain, BrainFailure, BrainStatus, BrainTool, BrainToolContext, BrainTurn } from './brain.ts'
export type { BrainService } from './service.ts'
