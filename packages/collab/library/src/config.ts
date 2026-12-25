/** settings、mcp、skills 段：共享库的分发目标与本机目录。 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { type ConfigSection, type McpPublicConfig, mcpPublic, objectSection, onlyKeys } from '@agent-mesh/infra/config'
import { ensure, integer, object } from '@agent-mesh/kernel/errors'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

// skills.targets 的键是 Agent 短名，最长 64 个字符。
const SkillsTargetKeySchema = Type.String({ pattern: '^[a-z][a-z0-9-]{0,63}$' })

/** 绝对路径看是否可执行；命令名按 PATH 逐个目录找。 */
export function commandResolvable(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const executable = (path: string) => {
    try {
      accessSync(path, fsConstants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  if (isAbsolute(command)) return executable(command)
  return (env.PATH ?? '').split(delimiter).some((dir) => dir && executable(join(dir, command)))
}

declare module '@agent-mesh/infra/config' {
  interface MeshConfig {
    settings?: { targets?: string[] }
    mcp?: {
      callLog?: { retentionDays: number }
      nodeDir?: string
      timeoutMs?: number
      relayTimeoutMs?: number
      targets?: string[]
      /** 守护只校验，由 mcp-public 命令使用。 */
      public?: Record<string, McpPublicConfig>
    }
    skills?: { nodeDir?: string; timeoutMs?: number; targets?: Record<string, string> }
  }
}

const settings: ConfigSection = {
  key: 'settings',
  parse(input, { config: { agents }, host }) {
    const settings = objectSection(input, 'settings')
    onlyKeys(settings, new Set(['targets']), 'settings')
    const { targets } = settings
    if (targets !== undefined) {
      ensure(Array.isArray(targets), 'settings.targets must be an array of agent IDs')
      for (const id of targets as string[]) {
        ensure(typeof id === 'string' && Object.hasOwn(agents, id), `settings.targets contains unknown agent: ${id}`)
        ensure(typeof host(agents[id].plugin).settingsFile === 'function', `settings.targets agent does not support global settings: ${id}`)
      }
    }
    return settings
  },
}

const mcp: ConfigSection = {
  key: 'mcp',
  parse(input, { config: { agents, warnings }, host }) {
    const mcp = objectSection(input, 'mcp')
    onlyKeys(mcp, new Set(['callLog', 'nodeDir', 'timeoutMs', 'relayTimeoutMs', 'targets', 'public']), 'mcp')
    mcp.timeoutMs = integer(mcp.timeoutMs as number | undefined, 15000, 100, 60000)
    if (mcp.relayTimeoutMs !== undefined) mcp.relayTimeoutMs = integer(mcp.relayTimeoutMs as number, 120000, 100, 600000)
    const callLog = mcp.callLog === undefined ? {} : objectSection(mcp.callLog, 'mcp.callLog')
    mcp.callLog = { retentionDays: integer(callLog.retentionDays as number | undefined, 30, 1, 365) }
    if (mcp.nodeDir !== undefined) ensure(typeof mcp.nodeDir === 'string' && isAbsolute(mcp.nodeDir), 'mcp.nodeDir must be an absolute path')
    if (mcp.public !== undefined) mcp.public = mcpPublic(mcp.public)
    if (mcp.targets !== undefined) {
      ensure(Array.isArray(mcp.targets), 'mcp.targets must be an array of agent IDs')
      for (const id of mcp.targets as string[]) {
        ensure(typeof id === 'string' && Object.hasOwn(agents, id), `mcp.targets contains unknown agent: ${id}`)
        const { mcpConfig } = host(agents[id].plugin)
        ensure(typeof mcpConfig === 'function', `mcp.targets agent does not support MCP configuration: ${id}`)
        // 守护的 PATH 可能比交互 shell 短，在守护同样的环境下跑 config check 才准。
        const { command } = mcpConfig!(agents[id])
        if (command && !commandResolvable(command))
          warnings.push(`agents.${id}: MCP 配置命令 ${command} 在当前 PATH 中找不到，MCP 分发会失败；给该 Agent 配 mcpCommand 写绝对路径`)
      }
    }
    return mcp
  },
}

const skills: ConfigSection = {
  key: 'skills',
  parse(input) {
    const skills = objectSection(input, 'skills')
    onlyKeys(skills, new Set(['nodeDir', 'timeoutMs', 'targets']), 'skills')
    skills.timeoutMs = integer(skills.timeoutMs as number | undefined, 15000, 100, 60000)
    if (skills.nodeDir !== undefined) ensure(typeof skills.nodeDir === 'string' && isAbsolute(skills.nodeDir), 'skills.nodeDir must be an absolute path')
    if (skills.targets !== undefined) {
      ensure(object(skills.targets), 'skills.targets must be an object')
      for (const [agentSlug, dir] of Object.entries(skills.targets as Record<string, unknown>)) {
        ensure(Value.Check(SkillsTargetKeySchema, agentSlug), `skills.targets key "${agentSlug}" must be a valid agent slug`)
        ensure(typeof dir === 'string' && isAbsolute(dir), `skills.targets["${agentSlug}"] must be an absolute path`)
      }
    }
    return skills
  },
}

export const librarySections: readonly ConfigSection[] = [settings, mcp, skills]
