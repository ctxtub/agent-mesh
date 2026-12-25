/**
 * `agent-mesh config check` 的只读检查器。
 * 边界：读 mesh.json 与同目录 mesh.env，核对「配置引用的变量名符合约定、
 *      在文件中存在且非空」，并复用 validateConfig 做结构校验；不加载
 *      env 进 process.env（文件是唯一来源）、不启动任何组件。
 *
 * 报错纪律：报告只出现变量名与行号，任何情况下不回显值。
 */
import { createPrivateKey, type JsonWebKey, type KeyObject, X509Certificate } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { MeshError, object } from '@agent-mesh/kernel/errors'
import { credentialStatus } from '../credential-status.ts'
import { envFileFor, readEnvFile } from '../env-file.ts'
import { ENVFILE_REF, type Env, isSecretRef } from '../secrets.ts'
import { type ConfigSection, type PluginResolver, validateConfig } from './index.ts'
import { sectionSecrets } from './sections.ts'

/** 插件清单声明的额外 mesh.env 变量（registry.pluginEnv 的条目形状）。 */
export interface DeclaredEnv {
  name: string
  description?: string
}

export interface ConfigCheckReport {
  ok: boolean
  errors: string[]
  warnings: string[]
}

/** 约定名中的标识片段：大写、`-` 转 `_`。 */
const norm = (s: string): string => s.toUpperCase().replaceAll('-', '_')

/** 解析文件的真实路径；文件不存在或不可解析时退回规范化绝对路径，供 envfile 同文件判定。 */
const canonicalPath = (filePath: string): string => {
  const abs = resolve(filePath)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

/** 递归收集原始配置中指向目标 env 文件的 envfile:<path>#<NAME> 变量名。 */
const collectEnvfileRefs = (value: unknown, targetPath: string, out: Set<string>): void => {
  if (typeof value === 'string') {
    const m = ENVFILE_REF.exec(value)
    if (m && isAbsolute(m[1]) && canonicalPath(m[1]) === targetPath) out.add(m[2])
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEnvfileRefs(item, targetPath, out)
    return
  }
  if (object(value)) {
    for (const item of Object.values(value)) collectEnvfileRefs(item, targetPath, out)
  }
}

interface EnvRef {
  label: string
  name: string
  expected?: string
}

/**
 * 读取并核对 console.public 的 TLS 文件（`config check` 与控制台公网模式启动共用）：
 * 两个文件都要读得到，证书是 X509、私钥能解析且与证书配对。报错只写字段名，不回显文件内容。
 */
export function loadConsolePublicTls(tls: { cert: string; key: string }): { cert: Buffer; key: Buffer } {
  const read = (field: 'cert' | 'key') => {
    let data: Buffer
    try {
      data = readFileSync(tls[field])
    } catch {
      throw new MeshError(-32602, `console.public.tls.${field} cannot be read`)
    }
    try {
      if (field === 'cert') new X509Certificate(data)
      else createPrivateKey(data)
    } catch {
      throw new MeshError(-32602, `console.public.tls.${field} is not a valid ${field === 'cert' ? 'certificate' : 'private key'}`)
    }
    return data
  }
  const cert = read('cert')
  const key = read('key')
  // 证书与私钥是否配对：比较两者公钥的 RSA 模数（JWK 的 n）。
  const modulus = (key: KeyObject): string | undefined => (key.export({ format: 'jwk' }) as JsonWebKey).n
  const certModulus = modulus(new X509Certificate(cert).publicKey)
  if (!certModulus || certModulus !== modulus(createPrivateKey(key)))
    throw new MeshError(-32602, 'console.public.tls.key does not match console.public.tls.cert')
  return { cert, key }
}

/**
 * 校验一份 mesh.json 与其同目录 mesh.env：结构错误、格式/权限错误、
 * 引用缺失/为空/命名不符约定进 errors；文件中未被引用的变量进 warnings。
 * 副作用：读两个文件。失败方式：不抛错，结论经返回值上交。
 */
export function checkConfig(
  configPath: string,
  deps: { plugins: PluginResolver; pluginEnv: readonly DeclaredEnv[]; sections?: readonly ConfigSection[] },
): ConfigCheckReport {
  const errors: string[] = []
  const warnings: string[] = []
  let raw: unknown
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch {
    return { ok: false, errors: ['mesh.json cannot be read'], warnings }
  }
  try {
    raw = JSON.parse(raw as string)
  } catch {
    return { ok: false, errors: ['mesh.json is not valid JSON'], warnings }
  }

  const envPath = envFileFor(configPath)
  const envFile = readEnvFile(envPath)
  errors.push(...envFile.errors)

  // 从原始配置收集全部 env 引用（防御性判型，畸形形状留给 validateConfig 报）。
  const refs: EnvRef[] = []
  const c = object(raw) ? raw : {}
  const peers = object(c.peers) ? c.peers : {}
  for (const [key, p] of Object.entries(peers)) {
    if (!object(p)) continue
    const alias = typeof p.alias === 'string' ? p.alias : undefined
    if (typeof p.secretEnv === 'string')
      refs.push({ label: `peers.${key}.secretEnv`, name: p.secretEnv, ...(alias ? { expected: `MESH_TO_${norm(alias)}` } : {}) })
    if (typeof p.inboundSecretEnv === 'string')
      refs.push({ label: `peers.${key}.inboundSecretEnv`, name: p.inboundSecretEnv, ...(alias ? { expected: `MESH_FROM_${norm(alias)}` } : {}) })
  }
  for (const { label, value, expected } of sectionSecrets(c, deps.sections ?? [])) {
    if (typeof value === 'string' && isSecretRef(value) && value.startsWith('env:'))
      refs.push({ label, name: value.slice(4), ...(expected ? { expected } : {}) })
    else if (expected && value !== undefined) errors.push(`${label} must be "env:${expected}"`)
  }

  for (const ref of refs) {
    if (ref.expected !== undefined && ref.name !== ref.expected) errors.push(`${ref.label} is ${ref.name}; expected ${ref.expected}`)
    if (!envFile.values.has(ref.name)) errors.push(`${ref.label}: ${ref.name} is missing from mesh.env`)
    else if (envFile.values.get(ref.name) === '') errors.push(`${ref.label}: ${ref.name} is empty in mesh.env`)
  }

  // 结构校验复用 validateConfig：缺失/为空的引用名补占位值，避免 secret()
  // 把同一问题再报一遍；短密钥、入站凭据重复等仍由它原样报出。
  const env: Env = Object.fromEntries(envFile.values)
  for (const ref of refs) if (!env[ref.name]) env[ref.name] = `${'x'.repeat(32)}${ref.name}`
  try {
    const validated = validateConfig(structuredClone(raw), env, { plugins: deps.plugins, sections: deps.sections })
    warnings.push(...validated.warnings)
    if (validated.console?.public) {
      try {
        loadConsolePublicTls(validated.console.public.tls)
      } catch (error) {
        errors.push((error as Error).message)
      }
    }
    // env: 引用缺失已经在上面报过。
    const reported = new Set(refs.map((ref) => `${envPath}#${ref.name}`))
    const { items } = credentialStatus(validated, {
      configPath,
      env: Object.fromEntries(envFile.values),
      plugins: deps.plugins,
      sections: deps.sections,
      fileEnv: envFile.values,
    })
    for (const row of items) {
      if (row.status === 'ok' || row.status === 'not-configured' || reported.has(row.location)) continue
      if (row.id === 'mesh-env' && (envFile.errors.length || refs.length)) continue
      const message = `${row.location}: ${row.status === 'too-open' ? 'credential file must be private' : 'credential is missing'}`
      if (row.status === 'too-open' && (row.id === 'agent-identity' || row.id === 'operator')) errors.push(message)
      else warnings.push(message)
    }
  } catch (error) {
    errors.push((error as Error).message)
  }

  // 未被配置或插件清单引用的文件键只给 warning（可能是残留变量）。
  const referenced = new Set(refs.map((ref) => ref.name))
  collectEnvfileRefs(raw, canonicalPath(envPath), referenced)
  for (const declared of deps.pluginEnv) referenced.add(declared.name)
  for (const key of envFile.values.keys())
    if (!referenced.has(key)) warnings.push(`mesh.env: ${key} is not referenced by the configuration or any plugin manifest`)

  return { ok: errors.length === 0, errors, warnings }
}
