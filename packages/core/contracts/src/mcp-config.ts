/** `timeoutSeconds`：单次工具调用最多等多久。宿主能按 MCP 设超时的才写进它的配置，写法和单位由各宿主的分发代码换算。 */
export type McpEntry = ({ transport: 'stdio'; command: string; args: string[] } | { transport: 'http'; url: string }) & { timeoutSeconds?: number }

/** 一个宿主的 MCP 配置读写面。 */
export interface McpConfig {
  transports: readonly McpEntry['transport'][]
  /** 写配置要用到的宿主命令行；直接写文件的宿主没有。 */
  command?: string
  list(): Promise<Map<string, unknown>>
  apply(name: string, entry: McpEntry): Promise<void>
  remove(name: string): Promise<void>
}

/** MCP 名称的写法，和 Mesh 自己那个的名称。 */
export const MCP_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const BUILTIN_MCP = 'agent_mesh'

/** 工具策略和调用记录共用同一套工具名约束。 */
export const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/
