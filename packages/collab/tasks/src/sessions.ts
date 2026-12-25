/** 宿主会话：把已认证的连接器换算成调用方作用域，核对执行凭据，并处理会话自身的命令。 */
import { inputQuestions, MCP_INSTRUCTIONS, sessionTools } from '@agent-mesh/contracts/commands'
import { driverCapabilities } from '@agent-mesh/contracts/driver'
import type { HostLookup } from '@agent-mesh/host'
import type { NodeInfo } from '@agent-mesh/host/node'
import type { Scope } from '@agent-mesh/host/scopes'
import type { MeshConfig } from '@agent-mesh/infra/config'
import type { HostIdentities } from '@agent-mesh/infra/host-identities'
import { buildInfo } from '@agent-mesh/infra/paths'
import { digest } from '@agent-mesh/kernel/crypto'
import { ensure } from '@agent-mesh/kernel/errors'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'
import type { Store } from '@agent-mesh/store'
import type { Engine } from './engine.ts'

type Loose = Record<string, any>

export interface SessionPorts {
  config: MeshConfig
  node: NodeInfo
  store: Store
  drivers: ReadonlyMap<string, any>
  engine: Engine
  hosts: HostLookup
  identities?: HostIdentities
}

export class Sessions {
  readonly #p: SessionPorts
  constructor(ports: SessionPorts) {
    this.#p = ports
  }

  /** connectorId 已通过连接器凭据认证；params 只用来选择它名下的 Agent 和正在进行的执行。 */
  hostScope(connectorId: string, params: Loose): Scope {
    const { node, engine, identities } = this.#p
    const { agentId } = params
    ensure(identities?.connectors.get(connectorId)?.agents.includes(agentId), 'Connector cannot use this agent', -32004)
    // 授权归整个宿主；执行信息只用来关联子任务。
    const scope: Scope = { id: digest([node.nodeId, connectorId, agentId]), agentId, deliveryMode: 'manual-inbox' }
    if (params.executionId) {
      const active = [...engine.active.values()].find(
        (a) => a.agent === agentId && a.attempt.id === params.executionId && a.attempt.epoch === params.epoch && !a.controller.signal.aborted,
      )
      if (active) Object.assign(scope, { parentTaskId: active.attempt.taskId, executionId: active.attempt.id, epoch: active.attempt.epoch })
    }
    return scope
  }

  /** 带执行凭据的调用只在那次执行仍在进行时有效；已经请求澄清的执行不能再派活。 */
  guard(scope: Scope, method: string): void {
    if (!scope.executionId) return
    const active = this.#p.engine.active.get(scope.parentTaskId)
    ensure(
      active !== undefined && active.attempt.id === scope.executionId && active.attempt.epoch === scope.epoch && !active.controller.signal.aborted,
      'Execution capability has expired',
      -32004,
    )
    if (['task.send', 'task.input'].includes(method))
      ensure(!this.#p.store.get('controls', scope.executionId), 'Clarification requested; end the current turn', -32004)
  }

  requestInput(scope: Scope, args: Loose): unknown {
    const driver = this.#p.drivers.get(scope.agentId)
    // 连接由宿主的多轮会话共用时不带执行凭据，由驱动按单轮句柄找到对应的执行。
    if (!scope.executionId && typeof driver?.requestInput === 'function') return driver.requestInput(args)
    ensure(args.turn === undefined, 'Unexpected turn')
    return this.#p.engine.requestInput(scope, args.question, inputQuestions(args))
  }

  /** 工具清单和使用说明由守护给，宿主那边的 MCP 进程不用跟着升级。 */
  info(scope: Scope): Loose {
    return {
      daemon: { version: PRODUCT_VERSION, ...buildInfo() },
      scopeId: scope.id,
      agentId: scope.agentId,
      deliveryMode: scope.deliveryMode ?? 'manual-inbox',
      instructions: MCP_INSTRUCTIONS,
      tools: sessionTools({ shellExec: this.#p.config.agents[scope.agentId]?.shellExec === true, requestInput: this.#canRequestInput(scope) }),
    }
  }
  #canRequestInput(scope: Scope): boolean {
    const driver = this.#p.drivers.get(scope.agentId)
    // 没有驱动的是只发起调用的宿主。它和共用连接的宿主一样，登记工具时还没有执行，调用时再核验。
    if (!driver || typeof driver.requestInput === 'function') return true
    return Boolean(scope.executionId) && driverCapabilities(driver).input
  }
}
