import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MCP_NAME, type McpEntry } from '@agent-mesh/contracts/mcp-config'
import { ensure, object, str } from '@agent-mesh/kernel/errors'
import { hasLiteralToken, SECRET_FILE } from '../shared/secret-file.ts'
import { parseToolPolicy, type ToolPolicy } from './tool-policy.ts'

export const DEFINITION = 'mcp.json'
export const MANIFEST = '.mesh-mcp.json'
export const MAX_PAYLOAD = 512 * 1024
const MAX_TIMEOUT_SECONDS = 3600
export const defaultNodeDir = () => join(homedir(), '.config/agent-mesh/mcp')

export type OAuthSettings = {
  clientId?: string
  clientSecret?: string
  scopes: string[]
  redirectUri: string
  authorizationEndpoint?: string
  tokenEndpoint?: string
  revocationEndpoint?: string
  /** 附加到授权链接上的非密钥参数，例如 Google 的 access_type=offline、prompt=consent。 */
  authorizationParams?: Record<string, string>
}

type Common = {
  name: string
  description?: string
  version?: string
  /** 工具白名单/黑名单，只在认证转发类 MCP 上允许。 */
  tools?: ToolPolicy
  /** 宿主等一次工具调用的上限，单位秒；缺省用宿主自己的默认值。 */
  timeoutSeconds?: number
  'agentMesh-meshId'?: unknown
  'agentMesh-agentId'?: unknown
}

export type Definition = Common &
  (
    | { transport: 'stdio'; auth: 'none'; command: string; args: string[]; env: Record<string, string> }
    | { transport: 'http'; auth: 'none'; url: string }
    | { transport: 'http'; auth: 'env'; url: string; headers: Record<string, string> }
    | { transport: 'http'; auth: 'oauth'; url: string; oauth: OAuthSettings }
  )

export type RelayedDefinition = Extract<Definition, { auth: 'env' | 'oauth' }>

/** 认证类 http MCP：宿主侧写 mcp-run stdio 条目，经守护转发，密钥只在主节点。 */
export function isRelayed(definition: Pick<Definition, 'transport'> & { auth?: unknown }): boolean {
  return definition.transport === 'http' && (definition.auth === 'env' || definition.auth === 'oauth')
}

/** 宿主配置里实际写入的 transport：认证类 http 写成 stdio。 */
export function hostTransport(summary: { transport?: unknown; auth?: unknown }): 'stdio' | 'http' {
  return summary.transport === 'http' && !isRelayed(summary as Definition) ? 'http' : 'stdio'
}

const REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/
const RESERVED_HEADERS = new Set([
  'host',
  'content-type',
  'content-length',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
  'connection',
  'transfer-encoding',
])

function httpsOrLoopback(value: unknown, field: string, loopbackOnly = false): string {
  const text = str(value, field, 2048)
  let url: URL | undefined
  try {
    url = new URL(text)
  } catch {}
  ensure(url && !url.username && !url.password && !text.includes('${'), `Invalid oauth.${field}`, -32602)
  const loopback = url!.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url!.hostname) && Boolean(url!.port)
  ensure(
    loopbackOnly ? loopback : url!.protocol === 'https:' || loopback,
    loopbackOnly ? 'oauth.redirectUri must be an http loopback address with a port' : `oauth.${field} must be HTTPS`,
    -32602,
  )
  return text
}

function parseHeaders(value: unknown): Record<string, string> {
  ensure(object(value) && Object.keys(value as object).length > 0, 'auth env requires headers', -32602)
  const entries = Object.entries(value as Record<string, unknown>)
  ensure(entries.length <= 16, 'Too many headers', -32602)
  return Object.fromEntries(
    entries.map(([key, raw]) => {
      const lower = key.toLowerCase()
      ensure(HEADER_NAME.test(key) && !RESERVED_HEADERS.has(lower) && !lower.startsWith('mcp-param-'), `Invalid header name: ${key}`, -32602)
      ensure(typeof raw === 'string' && raw.length <= 4096 && !/[\r\n\0]/.test(raw), `Invalid header value: ${key}`, -32602)
      ensure(
        /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(raw as string) && !hasLiteralToken(raw as string, key),
        'Use ${NAME} references to .env for MCP credentials',
        -32602,
      )
      return [key, raw as string]
    }),
  )
}

function parseOAuth(value: unknown): OAuthSettings {
  ensure(object(value), 'auth oauth requires an oauth object', -32602)
  const o = value as Record<string, unknown>
  const known = ['clientId', 'clientSecret', 'scopes', 'redirectUri', 'authorizationEndpoint', 'tokenEndpoint', 'revocationEndpoint', 'authorizationParams']
  ensure(
    Object.keys(o).every((key) => known.includes(key)),
    'Unknown oauth field',
    -32602,
  )
  const scopes = o.scopes ?? []
  ensure(
    Array.isArray(scopes) && scopes.length <= 32 && scopes.every((scope) => typeof scope === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]{1,512}$/.test(scope)),
    'Invalid oauth.scopes',
    -32602,
  )
  const result: OAuthSettings = { scopes: scopes as string[], redirectUri: httpsOrLoopback(o.redirectUri, 'redirectUri', true) }
  if (o.clientId !== undefined) {
    const clientId = str(o.clientId, 'clientId', 512)
    ensure(!clientId.includes('${') && !hasLiteralToken(clientId), 'Invalid oauth.clientId', -32602)
    result.clientId = clientId
  }
  if (o.clientSecret !== undefined) {
    ensure(typeof o.clientSecret === 'string' && REFERENCE.test(o.clientSecret), 'oauth.clientSecret must be a ${NAME} reference to .env', -32602)
    ensure(result.clientId !== undefined, 'oauth.clientSecret requires oauth.clientId', -32602)
    result.clientSecret = o.clientSecret as string
  }
  for (const key of ['authorizationEndpoint', 'tokenEndpoint', 'revocationEndpoint'] as const) {
    if (o[key] !== undefined) result[key] = httpsOrLoopback(o[key], key)
  }
  ensure(
    (result.authorizationEndpoint === undefined) === (result.tokenEndpoint === undefined),
    'oauth.authorizationEndpoint and oauth.tokenEndpoint go together',
    -32602,
  )
  if (o.authorizationParams !== undefined) {
    ensure(object(o.authorizationParams), 'Invalid oauth.authorizationParams', -32602)
    const reserved = new Set(['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource'])
    const params = Object.entries(o.authorizationParams as Record<string, unknown>)
    ensure(
      params.length <= 8 &&
        params.every(
          ([key, value]) =>
            /^[A-Za-z0-9_.-]{1,64}$/.test(key) &&
            !reserved.has(key) &&
            typeof value === 'string' &&
            value.length <= 256 &&
            !value.includes('${') &&
            !hasLiteralToken(value, key),
        ),
      'Invalid oauth.authorizationParams',
      -32602,
    )
    result.authorizationParams = Object.fromEntries(params) as Record<string, string>
  }
  return result
}

export function validName(value: unknown): string {
  const name = str(value, 'name', 32)
  ensure(MCP_NAME.test(name), 'Invalid MCP name; use a lowercase slug', -32602)
  return name
}

export function parseDefinition(text: string, name: string): Definition {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {}
  ensure(object(data), 'mcp.json must contain a JSON object', -32602)
  const d = data as Record<string, any>
  ensure(d.name === name, 'mcp.json name must match the package name', -32602)
  const auth = d.auth ?? 'none'
  ensure(['none', 'env', 'oauth'].includes(auth), 'MCP auth must be none, env or oauth', -32602)
  ensure(auth === 'none' || d.transport === 'http', 'auth env and oauth require an http MCP', -32602)
  ensure(auth === 'env' || !Object.hasOwn(d, 'headers'), 'Only auth env accepts headers', -32602)
  ensure(auth === 'oauth' || !Object.hasOwn(d, 'oauth'), 'Only auth oauth accepts an oauth object', -32602)
  ensure(
    !Object.hasOwn(d, 'tools') || auth === 'env' || auth === 'oauth',
    'tools.allow/deny need auth env or oauth: only relayed MCPs pass through the daemon, which enforces them',
    -32602,
  )
  ensure(
    d.timeoutSeconds === undefined || (Number.isSafeInteger(d.timeoutSeconds) && d.timeoutSeconds >= 1 && d.timeoutSeconds <= MAX_TIMEOUT_SECONDS),
    `timeoutSeconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`,
    -32602,
  )
  const common = {
    name,
    ...(d.description !== undefined ? { description: str(d.description, 'description', 512) } : {}),
    ...(d.version !== undefined ? { version: d.version } : {}),
    ...(d.tools !== undefined ? { tools: parseToolPolicy(d.tools) } : {}),
    ...(d.timeoutSeconds !== undefined ? { timeoutSeconds: d.timeoutSeconds as number } : {}),
    'agentMesh-meshId': d['agentMesh-meshId'],
    'agentMesh-agentId': d['agentMesh-agentId'],
  }
  if (d.transport === 'http') {
    ensure(!['command', 'args', 'env'].some((key) => Object.hasOwn(d, key)), 'HTTP MCP accepts only url, headers and oauth as connection settings', -32602)
    const url = str(d.url, 'url', 8192)
    let parsed: URL | undefined
    try {
      parsed = new URL(url)
    } catch {}
    ensure(parsed && ['http:', 'https:'].includes(parsed.protocol), 'MCP url must be HTTP or HTTPS', -32602)
    ensure(
      !url.includes('${') && !parsed!.username && !parsed!.password && !hasLiteralToken(url, ''),
      'HTTP MCP url must not contain credentials or references',
      -32602,
    )
    if (auth === 'env') return { ...common, transport: 'http', auth, url, headers: parseHeaders(d.headers) }
    if (auth === 'oauth') return { ...common, transport: 'http', auth, url, oauth: parseOAuth(d.oauth) }
    return { ...common, transport: 'http', auth: 'none', url }
  }
  ensure(d.transport === 'stdio' && !Object.hasOwn(d, 'url'), 'MCP transport must be stdio or http, with matching connection settings', -32602)
  const command = str(d.command, 'command', 4096)
  const args: string[] = d.args ?? []
  const env = d.env ?? {}
  ensure(Array.isArray(args) && args.every((arg) => typeof arg === 'string' && !arg.includes('\0')), 'Invalid stdio args', -32602)
  ensure(object(env), 'Invalid stdio env', -32602)
  const safeEnv = Object.entries(env).map(([key, value]) => {
    ensure(/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && !value.includes('\0'), 'Invalid stdio env', -32602)
    ensure(!hasLiteralToken(value as string, key), 'Use ${NAME} references to .env for MCP credentials', -32602)
    return [key, value]
  })
  const literal = args.some((arg, index) => hasLiteralToken(arg, args[index - 1]?.startsWith('-') ? args[index - 1] : ''))
  ensure(!literal, 'Use ${NAME} references to .env for MCP credentials', -32602)
  ensure(!command.includes('\0'), 'Invalid stdio command', -32602)
  return { ...common, transport: 'stdio', auth: 'none', command, args, env: Object.fromEntries(safeEnv) }
}

export function readPackageFile(dir: string, file: string): string {
  const path = join(dir, file)
  const info = lstatSync(path)
  ensure(info.isFile() && info.size <= MAX_PAYLOAD, `Invalid MCP package file: ${file}`, -32602)
  return readFileSync(path, 'utf8')
}

export function readNodeDefinition(dir: string, name: string): Definition {
  const path = join(dir, validName(name))
  ensure(lstatSync(path).isDirectory(), 'Invalid MCP node replica', -32602)
  return parseDefinition(readPackageFile(path, DEFINITION), name)
}

export function readNodeEnv(dir: string, name: string): string {
  const path = join(dir, name)
  return existsSync(join(path, SECRET_FILE)) ? readPackageFile(path, SECRET_FILE) : ''
}

export const HOST_FILE_PLACEHOLDER = '<Agent 身份文件>'

/**
 * 写进宿主配置的条目。认证类 http MCP 写成带该 Agent 身份文件的 mcp-run stdio 条目，
 * 宿主配置里不出现地址和任何密钥；hostFile 缺省时用占位（只用于展示）。
 */
export function launchEntry(
  definition: Pick<Definition, 'name' | 'transport' | 'timeoutSeconds'> & { url?: string; auth?: unknown },
  nodeDir: string,
  meshBin: string,
  hostFile?: string,
): McpEntry {
  const relayed = isRelayed(definition)
  const timeout = definition.timeoutSeconds === undefined ? {} : { timeoutSeconds: definition.timeoutSeconds }
  if (definition.transport === 'http' && !relayed) return { transport: 'http', url: definition.url!, ...timeout }
  const args = [meshBin, 'mcp-run', definition.name]
  if (nodeDir !== defaultNodeDir()) args.push('--node-dir', nodeDir)
  if (relayed) args.push('--host-file', hostFile ?? HOST_FILE_PLACEHOLDER)
  return { transport: 'stdio', command: process.execPath, args, ...timeout }
}
