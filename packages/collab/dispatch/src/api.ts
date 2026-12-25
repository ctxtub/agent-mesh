export type * from './config.ts'

import { type Port, port } from '@agent-mesh/host'
import type { RefreshClock } from '@agent-mesh/models'
import type { FetchLike } from './decision.ts'
import type { DispatchService } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 自动选择执行者：公共策略、候选信息、决策与失败判定。 */
    meshDispatch: DispatchService
  }
}

/** 决策请求的出站 fetch，测试注入。 */
export const $decisionFetch: Port<FetchLike> = port('decision-fetch')
/** 公共策略同步循环的时钟，测试注入。 */
export const $policyClock: Port<RefreshClock> = port('policy-clock')

export type { DispatchService } from './service.ts'
