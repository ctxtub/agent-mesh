import type { parseEnv } from 'node:util'
import { ensure } from '@agent-mesh/kernel/errors'
import type { Definition } from './package.ts'

/** 守护进程拉起的 MCP 子进程可以继承的环境变量。守护的环境里有 mesh.env 载入的节点令牌，不能整个传下去。 */
const BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']
export const baseEnv = () => Object.fromEntries(BASE_ENV_KEYS.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])))

// base：子进程继承的环境。mcp-run 由宿主拉起，沿用宿主给的环境；守护内的工具探测传 baseEnv()。
export function expandStdio(
  definition: Extract<Definition, { transport: 'stdio' }>,
  values: ReturnType<typeof parseEnv>,
  base: NodeJS.ProcessEnv = process.env,
) {
  const expand = (text: string) =>
    text.replace(/\$\{([^{}]+)\}/g, (_, key: string) => {
      ensure(Object.hasOwn(values, key), `Missing .env variable: ${key}`)
      return values[key]!
    })
  return {
    args: definition.args.map(expand),
    env: { ...base, ...Object.fromEntries(Object.entries(definition.env).map(([key, value]) => [key, expand(value)])) },
  }
}
