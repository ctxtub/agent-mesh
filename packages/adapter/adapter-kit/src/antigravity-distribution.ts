import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { McpConfig, McpEntry } from '@agent-mesh/contracts/mcp-config'
import type { ModelCatalogSource } from '@agent-mesh/contracts/planes'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { ensure, object, str } from '@agent-mesh/kernel/errors'
import type { AgentConfig } from './manifest.ts'
import { normalizeEntry, transports } from './native-mcp.ts'

function resolveProfile(agent: AgentConfig, userdata: string) {
  let id = agent.t3InstanceId === undefined ? undefined : str(agent.t3InstanceId, 't3InstanceId', 256)
  let profile: string
  if (agent.profile !== undefined) {
    profile = str(agent.profile, 'Antigravity profile', 4096)
    ensure(isAbsolute(profile), 'Antigravity profile must be an absolute path')
  } else {
    const settingsFile = join(userdata, 'settings.json')
    let settings: unknown
    try {
      settings = JSON.parse(readFileSync(settingsFile, 'utf8'))
    } catch (error) {
      throw new Error(`Cannot read T3 provider instances from ${settingsFile}`, { cause: error })
    }
    const instances = object(settings) ? settings.providerInstances : undefined
    ensure(object(instances), 'Invalid T3 providerInstances')
    const eligible = Object.entries(instances as Record<string, unknown>)
      .filter(([, row]) => object(row) && row.driver === 'antigravity' && row.enabled === true)
      .map(([key]) => key)
    if (id !== undefined) ensure(eligible.includes(id), `T3 Antigravity instance is missing or disabled: ${id}`)
    else {
      ensure(eligible.length > 0, 'No enabled T3 Antigravity instance; configure profile')
      ensure(eligible.length === 1, `Multiple enabled T3 Antigravity instances (${eligible.join(', ')}); configure t3InstanceId or profile`)
    }
    id ??= eligible[0]
    const hash = createHash('sha256').update(id).digest('hex')
    profile = join(userdata, 'providers', 'antigravity', hash)
  }
  ensure(id === undefined || (id !== '.' && id !== '..' && !/[/\\\0]/.test(id)), 'Invalid t3InstanceId')
  ensure(statSync(join(profile, 'config'), { throwIfNoEntry: false })?.isDirectory(), `Antigravity profile must contain a config directory: ${profile}`)
  return { profile: realpathSync(profile), id }
}

export function configureAntigravity(agent: AgentConfig): void {
  const t3 = join(homedir(), '.t3')
  const userdata = agent.t3UserdataDir === undefined ? join(t3, 'userdata') : str(agent.t3UserdataDir, 't3UserdataDir', 4096)
  const caches = agent.t3CachesDir === undefined ? join(t3, 'caches') : str(agent.t3CachesDir, 't3CachesDir', 4096)
  ensure(isAbsolute(userdata) && isAbsolute(caches), 'T3 userdata and caches directories must be absolute paths')
  const { profile, id } = resolveProfile(agent, userdata)
  agent.profile = profile
  agent.t3CachesDir = caches
  if (id !== undefined) agent.t3InstanceId = id
}

function catalogModel(row: unknown) {
  if (!object(row) || typeof row.slug !== 'string' || !row.slug.trim()) return []
  const descriptors = object(row.capabilities) ? row.capabilities.optionDescriptors : undefined
  const level = Array.isArray(descriptors)
    ? descriptors.find((d: unknown): d is Record<string, unknown> => object(d) && d.id === 'thought_level' && d.type === 'select')
    : undefined
  const effortIds: string[] = Array.isArray(level?.options)
    ? level.options.flatMap((option: unknown) => (object(option) && typeof option.id === 'string' && option.id.trim() ? [option.id] : []))
    : []
  const efforts = [...new Set(effortIds)].map((id) => ({ id }))
  const defaultEffort = level?.currentValue
  return [
    {
      id: row.slug,
      ...(typeof row.name === 'string' && row.name.trim() ? { name: row.name } : {}),
      default: row.isDefault === true,
      ...(efforts.length ? { efforts } : {}),
      ...(typeof defaultEffort === 'string' && effortIds.includes(defaultEffort) ? { defaultEffort } : {}),
    },
  ]
}

export function antigravityModelCatalog(agent: AgentConfig): ModelCatalogSource {
  return {
    async models() {
      if (!agent.t3InstanceId) return { models: [] }
      const path = join(agent.t3CachesDir, `${agent.t3InstanceId}.json`)
      let cache: unknown
      try {
        cache = JSON.parse(await readFile(path, 'utf8'))
      } catch {
        return { models: [] }
      }
      if (
        !object(cache) ||
        cache.instanceId !== agent.t3InstanceId ||
        !object(cache.auth) ||
        cache.auth.status !== 'authenticated' ||
        !Array.isArray(cache.models)
      ) {
        return { models: [] }
      }
      return { models: cache.models.flatMap(catalogModel) }
    },
  }
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function antigravityMcpConfig(agent: AgentConfig): McpConfig {
  const path = join(agent.profile, 'config', 'mcp_config.json')
  async function load() {
    const source = await readFile(path, 'utf8').catch((error) => {
      if (missing(error)) return undefined
      throw error
    })
    let config: unknown
    try {
      config = source?.trim() ? JSON.parse(source) : {}
    } catch (error) {
      throw new Error(`Invalid Antigravity MCP JSON: ${path}`, { cause: error })
    }
    if (!object(config) || (Object.hasOwn(config, 'mcpServers') && !object(config.mcpServers))) {
      throw new Error(`Invalid Antigravity MCP configuration: ${path}`)
    }
    return { source, config, servers: (config.mcpServers ?? {}) as Record<string, unknown> }
  }
  async function change(name: string, entry?: McpEntry) {
    const { source, config, servers } = await load()
    const updated = new Map(Object.entries(servers))
    const timeout = entry?.timeoutSeconds ? { timeoutSeconds: entry.timeoutSeconds } : {}
    if (entry?.transport === 'stdio') {
      updated.set(name, { command: entry.command, args: entry.args, ...timeout })
    } else if (entry) {
      updated.set(name, { serverUrl: entry.url, ...timeout })
    } else if (!updated.delete(name)) return
    await atomicWrite(path, `${JSON.stringify({ ...config, mcpServers: Object.fromEntries(updated) }, null, 2)}\n`, {
      beforeRename() {
        let current: string | undefined
        try {
          current = readFileSync(path, 'utf8')
        } catch (error) {
          if (!missing(error)) throw error
        }
        ensure(source === current, `Antigravity MCP configuration changed during write: ${path}`)
      },
    })
  }
  return {
    transports,
    async list() {
      const { servers } = await load()
      return new Map(
        Object.entries(servers).map(([name, entry]) => {
          if (!object(entry)) return [name, entry]
          const { serverUrl, url, ...rest } = entry
          const endpoint = serverUrl ?? url
          return [name, normalizeEntry(typeof endpoint === 'string' ? { type: 'http', ...rest, url: endpoint } : entry)]
        }),
      )
    },
    apply: change,
    remove: change,
  }
}
