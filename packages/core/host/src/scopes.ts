/** 调用方作用域：来源标注和 operator 门禁。 */
import { ensure } from '@agent-mesh/kernel/errors'
import type { NodeInfo } from './node.ts'

/** 命令的调用方作用域，由控制 socket 认证后给出。 */
export type Scope = Record<string, any>

/** 写入共享库审计的来源；agentId 是「节点/Agent」引用，operator 直接调用时没有。 */
export interface Origin {
  nodeId: string
  agentId?: string
  localAgentId: string | undefined
  taskId: string | undefined
}

export function originOf(scope: Scope, node: Pick<NodeInfo, 'nodeId' | 'ref'>): Origin {
  return {
    nodeId: node.nodeId,
    ...(scope.agentId ? { agentId: node.ref(scope.agentId) } : {}),
    localAgentId: scope.agentId ?? undefined,
    taskId: scope.parentTaskId ?? undefined,
  }
}

export function requireOperator(scope: Scope, message = 'Operator command required'): void {
  ensure(scope.operator, message, -32004)
}
