/** Agent Card 构造：由节点配置和驱动能力生成，不读写数据。 */
import { driverCapabilities } from '@agent-mesh/contracts/driver'
import { LIBRARY_EXTENSIONS } from '@agent-mesh/contracts/extensions'
import { SOURCE_EXTENSION } from '@agent-mesh/contracts/source'
import type { NodeInfo } from '@agent-mesh/host/node'
import type { MeshConfig } from '@agent-mesh/infra/config'
import { A2A_VERSION, MODEL_EXTENSION } from '@agent-mesh/kernel/a2a'
import { MeshError } from '@agent-mesh/kernel/errors'
import { PRODUCT_VERSION } from '@agent-mesh/kernel/version'

type Loose = Record<string, any>

export interface CardSource {
  config: MeshConfig
  node: NodeInfo
  drivers: ReadonlyMap<string, any>
}

export function agentCard({ config, node, drivers }: CardSource, agent: string, baseUrl: string): Loose {
  const a = config.agents[agent] as Loose | undefined
  const driver = drivers.get(agent)
  if (!a || !driver) throw new MeshError(-32004, 'Unknown agent')
  const desc = driverCapabilities(driver)
  return {
    name: node.ref(agent),
    description: a.description ?? `${a.plugin} agent hosted by a device Mesh`,
    version: PRODUCT_VERSION,
    supportedInterfaces: [{ url: `${baseUrl}/a2a/${agent}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_VERSION }],
    capabilities: {
      streaming: false,
      pushNotifications: config.pushTargets.length > 0,
      extendedAgentCard: false,
      steer: desc.steer === true,
      // 顺序是对外契约：来源、共享库、模型选择。
      extensions: [
        { uri: SOURCE_EXTENSION, description: 'Node-attested caller in message.metadata.mesh.source', required: false },
        ...Object.values(LIBRARY_EXTENSIONS).map((extension) => ({ ...extension, required: false })),
        ...(desc.modelSelection ? [{ uri: MODEL_EXTENSION, description: 'Task-scoped model selection in message.metadata.mesh.model', required: false }] : []),
      ],
    },
    defaultInputModes: desc.inputModes,
    defaultOutputModes: desc.outputModes,
    skills: a.skills.map((id: string) => ({ id, name: id, description: `${id} through ${agent}`, tags: [id] })),
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  }
}
