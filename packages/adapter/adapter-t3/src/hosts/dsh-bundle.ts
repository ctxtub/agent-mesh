import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentConfig } from '@agent-mesh/adapter-kit'
import { normalizeEntry, transports } from '@agent-mesh/adapter-kit/native-mcp'
/**
 * DSH ACP 配置 bundle 的写入面与用户级设定文件路径。
 *
 * bundle 行格式是 DSH Cordis 的 `@deepseek-ai/dsh-mcp-client` 契约：`cordis.patch.yml`
 * 提供一个 insert 数组，每行 `{id, name, config}`；JSON 是 YAML 的子集，生成文件可以
 * 直接由 DSH ACP profile 和分发器读取。每个 T3 实例有独立的 bundle 目录。
 */
import type { McpConfig, McpEntry } from '@agent-mesh/contracts/mcp-config'
import { atomicWrite } from '@agent-mesh/infra/atomic-file'
import { ensure, str } from '@agent-mesh/kernel/errors'

const PLUGIN = '@deepseek-ai/dsh-mcp-client'
const PATCH = 'cordis.patch.yml'

type Row = {
  id: string
  name: string
  config: { serverName: string; transport: string; [key: string]: unknown }
}

/** DSH 用户级设定文件：`$DSH_HOME/AGENTS.md`（`DSH_HOME` 支持 `~` 前缀，缺省 `~/.dsh`）。 */
export function dshSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolve(env.DSH_HOME?.trim().replace(/^~(?=\/|$)/, homedir()) || join(homedir(), '.dsh')), 'AGENTS.md')
}

/**
 * 一个 DSH bundle 的读写面：目录内维护 `package.json`（`dsh.bundle.patch` 指向补丁）、
 * `README.md` 与 `cordis.patch.yml`；行按 `id` 排序，读取时归一化回标准 MCP 条目用于漂移检测。
 */
function dshBundleMcpConfig(options: { dir: string; name: string; readme: string }): McpConfig {
  const { dir, name, readme } = options
  const patch = join(dir, PATCH)
  const read = async (): Promise<Row[]> => {
    let text: string
    try {
      text = await readFile(patch, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const document = JSON.parse(text)
    if (Array.isArray(document) && document.length === 0) return []
    if (!Array.isArray(document) || document.length !== 1 || !Array.isArray(document[0].insert)) throw new Error('Invalid DSH MCP bundle patch')
    return document[0].insert
  }
  const write = async (rows: Row[]) => {
    await mkdir(dir, { recursive: true })
    await atomicWrite(join(dir, 'package.json'), `${JSON.stringify({ name, dsh: { bundle: { patch: `./${PATCH}` } } }, null, 2)}\n`)
    await atomicWrite(join(dir, 'README.md'), readme)
    await atomicWrite(patch, `${JSON.stringify(rows.length ? [{ insert: rows }] : [], null, 2)}\n`)
  }
  return {
    transports,
    async list() {
      return new Map(
        (await read()).map(({ id, name, config: { serverName, ...entry } }) => [
          serverName,
          id === `mesh-mcp-${serverName}` && name === PLUGIN ? normalizeEntry(entry) : { id, name, ...entry },
        ]),
      )
    },
    async apply(name: string, { timeoutSeconds, ...entry }: McpEntry) {
      const rows = (await read()).filter((row) => row.config.serverName !== name)
      rows.push({
        id: `mesh-mcp-${name}`,
        name: PLUGIN,
        config: {
          ...entry,
          serverName: name,
          transport: entry.transport === 'http' ? 'streamable-http' : 'stdio',
          ...(timeoutSeconds ? { toolCallTimeoutMs: timeoutSeconds * 1000 } : {}),
        },
      })
      rows.sort((a, b) => a.id.localeCompare(b.id))
      await write(rows)
    },
    async remove(name: string) {
      await write((await read()).filter((row) => row.config.serverName !== name))
    },
  }
}

/** bundle 目录名直接用 T3 实例键（configure 已校验 `[\w-][\w.:-]*`，无路径分隔符）。 */
function acpInstanceId(agent: AgentConfig): string {
  const id = str(agent.t3InstanceId, 't3InstanceId', 256)
  ensure(/^[\w-][\w.:-]*$/.test(id), 'Invalid t3InstanceId')
  return id
}

/** 包名须为小写 npm 名：实例键小写并把非 `[a-z0-9-]` 的连续字符折叠为一个 `-`。 */
function acpPackageName(id: string): string {
  return `dsh-acp-mcp-${id.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
}

function acpReadme(id: string): string {
  return `# dsh-acp-mcp（t3InstanceId：${id}）

这是 Mesh MCP 库经 T3 ACP 分发给本 Agent 的 DSH 配置 bundle，由分发器按本节点的
\`mcp.targets\` 生成。配置仅由 \`cordis.patch.yml\` 提供，除共享 MCP 库条目外，内置
\`agent_mesh\` 桥以本 Agent 自己的身份文件运行。请勿手工编辑其中的 MCP 条目，修改会被标为漂移。

该 bundle 仅由本 Agent 的 DSH acp profile 以 \`link:\` 依赖引用（见
docs/03-宿主接入/DSH接入指南.md）。
`
}

/**
 * host "dsh"（T3 ACP）的分发面：每个 Agent 独立 bundle，落在
 * `~/.local/share/agent-mesh/dsh-acp/<t3InstanceId>`；分发器经它写入共享 MCP 条目与
 * 内置 `agent_mesh`（身份是该 Agent 自己），DSH acp profile 用 `link:` 引用该目录。
 */
export function dshAcpMcpConfig(agent: AgentConfig): McpConfig {
  const id = acpInstanceId(agent)
  return dshBundleMcpConfig({
    dir: join(homedir(), '.local/share/agent-mesh/dsh-acp', id),
    name: acpPackageName(id),
    readme: acpReadme(id),
  })
}
