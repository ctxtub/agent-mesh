import type { TranscriptCaps } from '@agent-mesh/contracts/transcript'
import { type Port, port } from '@agent-mesh/host'
import type { Engine } from './engine.ts'
import type { PushService } from './push.ts'
import type { Sessions } from './sessions.ts'

type Loose = Record<string, any>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 本机任务引擎。 */
    meshEngine: Engine
    /** 本机能接单的宿主驱动，键为短 Agent id。 */
    meshDrivers: ReadonlyMap<string, any>
    meshPush: PushService
    /** 本机 Agent 对外的 A2A 入口：HTTP 入站和本机委派共用。 */
    meshAgentApi: AgentApi
    /** 宿主会话的调用方身份。 */
    meshSessions: Sessions
  }
  interface Events {
    /** 本机任务进入终态。 */
    'mesh/task-finished'(event: { taskId: string; agent: string; state: 'completed' | 'failed' | 'canceled' }): void
  }
}

export interface AgentApi {
  has(agent: string): boolean
  /** 仍在接单；停机后为 false。 */
  ready(): boolean
  card(agent: string, baseUrl: string): Loose
  rpc(agent: string, owner: string, method: string, params?: Loose, signal?: AbortSignal, localSource?: Loose): Promise<unknown>
}

/** 按 Agent id 替换宿主驱动，测试注入。 */
export const $driverOverrides: Port<ReadonlyMap<string, any>> = port('driver-overrides')
/** 对账查询超时（毫秒），测试注入。 */
export const $recoveryQueryMs: Port<number> = port('recovery-query-ms')
/** 单个任务的转录上限，测试注入。 */
export const $transcriptCaps: Port<Partial<TranscriptCaps>> = port('transcript-caps')

export type { Engine } from './engine.ts'
export type { Sessions } from './sessions.ts'
