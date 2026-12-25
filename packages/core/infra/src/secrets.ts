/**
 * 凭据引用解析与秘密集合登记。
 * 边界：只做环境变量 / env 文件引用解析与秘密值的枚举登记；不持久化、不触网。
 */
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { ensure, object } from '@agent-mesh/kernel/errors'

/** 环境变量表，形状与 process.env 相同。 */
export type Env = Record<string, string | undefined>

/**
 * `env:` 前缀引用解析：字符串以 `env:` 开头时读对应环境变量（缺失解析为空串），
 * 其余值原样返回。配置中的 baseUrl/apiKey/token 经此避免明文落盘。
 * 副作用：读 env。失败方式：不抛错，缺失变量解析为 ''。
 */
export function resolveEnvRef(value: unknown, env: Env = process.env): unknown {
  if (typeof value !== 'string' || !value.startsWith('env:')) return value
  return env[value.slice('env:'.length)] ?? ''
}

/** `envfile:<绝对路径>#NAME` 引用的形状。 */
export const ENVFILE_REF = /^envfile:(\/[^#]+)#([A-Za-z_][A-Za-z0-9_]*)$/

/** 密钥引用是否为受支持的形式：`env:NAME` 或 `envfile:<绝对路径>#NAME`。 */
export function isSecretRef(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return true
  const m = ENVFILE_REF.exec(value)
  return Boolean(m && isAbsolute(m[1]))
}

const envFileCache = new Map<string, { mtimeMs: number; size: number; values: Map<string, string> }>()

/** 解析 env 文件文本：KEY=VALUE 行，忽略空行与 # 注释，可带 export 前缀，值两侧成对引号去掉。 */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trim()
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1)
    if (!values.has(key)) values.set(key, value)
  }
  return values
}

/** 读 env 文件中的一个键（按 mtime 与大小缓存）；文件不存在或无此键返回 ''。值不进日志与报错。 */
function readEnvFileKey(path: string, key: string): string {
  try {
    const st = statSync(path)
    let cached = envFileCache.get(path)
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      cached = { mtimeMs: st.mtimeMs, size: st.size, values: parseEnvFile(readFileSync(path, 'utf8')) }
      envFileCache.set(path, cached)
    }
    return cached.values.get(key) ?? ''
  } catch {
    envFileCache.delete(path)
    return ''
  }
}

/**
 * 密钥引用解析：`env:NAME` 读环境变量，`envfile:<绝对路径>#NAME` 在调用时读文件；
 * 缺失一律解析为 ''，其余值原样返回。副作用：读 env 或文件。失败方式：不抛错。
 */
export function resolveSecretRef(value: unknown, env: Env = process.env): unknown {
  if (typeof value !== 'string') return value
  if (value.startsWith('env:')) return resolveEnvRef(value, env)
  const m = ENVFILE_REF.exec(value)
  if (m) return isAbsolute(m[1]) ? readEnvFileKey(m[1], m[2]) : ''
  return value
}

/** 解析 secretEnv 引用：指向的环境变量必须存在、不少于 32 个字符、不含换行，否则报 -32602。 */
export function secret(ref: unknown, env: Env = process.env): string {
  const r = ref as Record<string, unknown>
  ensure(object(ref) && typeof r.secretEnv === 'string', 'Credentials require secretEnv')
  const value = env[r.secretEnv as string]
  ensure(typeof value === 'string' && value.length >= 32 && !/[\r\n]/.test(value), `Missing or short secret: ${r.secretEnv}`)
  return value as string
}

/** SecretRegistry 消费的配置面：只声明本文件读取的键。 */
interface SecretConfigShape {
  peers?: Record<string, { token?: unknown; inboundToken?: unknown }>
}

/** 需要从日志和诊断里抹掉的密钥：配置里的节点间令牌，加上运行期签发的会话凭据。operator 令牌由守护另行加入。 */
export class SecretRegistry {
  private readonly config: SecretConfigShape
  private readonly runtime = new Map<string, string>()

  constructor(config: SecretConfigShape) {
    this.config = config
  }

  /** 登记一枚运行期密钥，同键覆盖。 */
  set(key: string, value: string): void {
    this.runtime.set(key, value)
  }

  /** 注销一枚运行期密钥。 */
  delete(key: string): void {
    this.runtime.delete(key)
  }

  list(): string[] {
    const peers = Object.values(this.config.peers ?? {}).flatMap(({ token, inboundToken }) => [token, inboundToken])
    return [...(peers.filter(Boolean) as string[]), ...this.runtime.values()]
  }
}
