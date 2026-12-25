/**
 * mesh.env 文件的唯一解析与加载实现。
 * 边界：只解析 `KEY=VALUE` 行格式、校验文件权限与属主、把合格值写入给定
 *      env 面；不做配置语义解释（哪个键被谁引用由 config-check 判定），
 *      不做引号/转义/export 前缀/变量展开处理。
 *
 * 报错纪律：任何错误信息只出现变量名与行号，绝不回显行内容或值——
 * mesh.env 承载凭据，错误文本会进入 CLI stderr 与部署日志。
 */
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { MeshError } from '@agent-mesh/kernel/errors'
import type { Env } from './secrets.ts'

const KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/

/** mesh.json 的配套 env 文件路径：固定为同目录 mesh.env。 */
export function envFileFor(configPath: string): string {
  return join(dirname(resolve(configPath)), 'mesh.env')
}

/**
 * 逐行解析 mesh.env 文本：空行与 `#` 注释行忽略，其余行必须是
 * `KEY=VALUE`；KEY 匹配 ^[A-Z][A-Z0-9_]*$ 且不得重复（大小写原样比较），
 * VALUE 为第一个 `=` 之后到行尾的原文（允许空串）。
 * 收集全部错误而不在第一条停；每条错误带行号、不回显行内容。
 * 副作用：无。失败方式：不抛错，错误经返回值 errors 上交。
 */
export function parseEnvText(text: string): { values: Map<string, string>; errors: string[] } {
  const values = new Map<string, string>()
  const firstDefined = new Map<string, number>()
  const errors: string[] = []
  const lines = text.split('\n')
  // 末尾空行忽略：文件以换行结尾时 split 产生的尾部空元素不占行号。
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  for (const [index, line] of lines.entries()) {
    const n = index + 1
    if (line.trim() === '') continue
    if (line.trimStart().startsWith('#')) continue
    if (line.includes('\r')) {
      errors.push(`mesh.env line ${n}: carriage return is not allowed`)
      continue
    }
    const eq = line.indexOf('=')
    if (eq === -1) {
      errors.push(`mesh.env line ${n}: expected KEY=VALUE`)
      continue
    }
    const key = line.slice(0, eq)
    if (!KEY_PATTERN.test(key)) {
      errors.push(`mesh.env line ${n}: invalid variable name`)
      continue
    }
    const first = firstDefined.get(key)
    if (first !== undefined) {
      errors.push(`mesh.env line ${n}: duplicate ${key} (first defined on line ${first})`)
      continue
    }
    firstDefined.set(key, n)
    values.set(key, line.slice(eq + 1))
  }
  return { values, errors }
}

/**
 * 读取并校验 mesh.env 文件本体：ENOENT 视为「未配置」返回 exists:false；
 * 存在则必须是普通文件（非符号链接）、权限 0600 或更严、属主为当前用户——
 * 任一不合格直接报错，不读取内容。合格才解析文本。
 * 副作用：读文件元数据与内容。失败方式：不抛错，错误经返回值 errors 上交；
 *          ENOENT 以外的 lstat 异常原样抛出。
 */
export function readEnvFile(path: string): { exists: boolean; values: Map<string, string>; errors: string[] } {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, values: new Map(), errors: [] }
    throw error
  }
  const errors: string[] = []
  if (!stat.isFile() || stat.isSymbolicLink()) errors.push('mesh.env must be a regular file')
  else if ((stat.mode & 0o077) !== 0) errors.push('mesh.env must have mode 0600 or stricter')
  else if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) errors.push('mesh.env must be owned by the current user')
  if (errors.length) return { exists: true, values: new Map(), errors }
  const { values, errors: parseErrors } = parseEnvText(readFileSync(path, 'utf8'))
  return { exists: true, values, errors: parseErrors }
}

/**
 * 把 mesh.env 的值写入 env（默认 process.env）：文件是唯一来源，
 * 覆盖已有同名变量。文件不存在为空操作；格式/权限不合格抛 MeshError(-32602)，
 * message 为全部错误的 `; ` 拼接（只含变量名与行号）。
 * 副作用：写 env。失败方式：throw MeshError(-32602)。
 */
export function loadEnvFile(path: string, env: Env = process.env): { loaded: boolean; keys: string[] } {
  const { exists, values, errors } = readEnvFile(path)
  if (!exists) return { loaded: false, keys: [] }
  if (errors.length) throw new MeshError(-32602, errors.join('; '))
  for (const [key, value] of values) env[key] = value
  return { loaded: true, keys: [...values.keys()] }
}
