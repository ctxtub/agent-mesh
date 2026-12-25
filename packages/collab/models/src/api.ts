import { type Port, port } from '@agent-mesh/host'
import type { RefreshClock } from './refresh.ts'
import type { ModelsService } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 全网 Agent 的模型目录、额度与冷却。 */
    meshModels: ModelsService
  }
}

/** 目录与额度刷新的时钟，测试注入。 */
export const $refreshClock: Port<RefreshClock> = port('refresh-clock')

export type { QuotaManager } from './quota.ts'
export { type RefreshClock, systemClock } from './refresh.ts'
export type { ModelsService } from './service.ts'
