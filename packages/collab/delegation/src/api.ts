import type {} from '@agent-mesh/host'
import type { Delegations } from './delegation.ts'
import type { AgentDirectory } from './directory.ts'
import type { Inbox } from './inbox.ts'
import type { Callbacks } from './push-callbacks.ts'

type Loose = Record<string, any>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 发给其他 Agent（含本机）的任务。 */
    meshDelegations: Delegations
    /** 全网 Agent 目录：本机实时探测，其他节点定时同步。 */
    meshDirectory: AgentDirectory
    /** 委派结果与待办的投递记录，供发起方领取。 */
    meshInbox: Inbox
    /** 其他节点推送回来的任务事件。 */
    meshCallbacks: Callbacks
  }
  interface Events {
    /** 发出的委派进入终态。 */
    'mesh/delegation-finished'(event: { record: Loose }): void
  }
}

export type { Delegations } from './delegation.ts'
export type { AgentDirectory } from './directory.ts'
export { delegationDisposition } from './envelope.ts'
export type { Inbox } from './inbox.ts'
export type { Callbacks } from './push-callbacks.ts'
