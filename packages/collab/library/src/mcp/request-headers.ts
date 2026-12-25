/**
 * 2026-07-28 起的 MCP 请求头：协议版本、方法、名称和工具点名的参数，要在 HTTP 头里再写一遍，
 * 和正文对不上上游会拒绝。消息自己在 _meta 里写了版本才加，旧协议的消息不变。
 */
import { object } from '@agent-mesh/kernel/errors'

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
const VISIBLE = /^[\x21-\x7e]+$/
const FIELD_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
/** 各方法的 Mcp-Name 取自哪个参数。 */
const NAMED = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
])

/** 头里放不下的值写成 Base64：非 ASCII、控制字符、首尾空白，以及本身就像编码结果的。 */
function encode(value: string): string {
  const plain = /^(?:[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?)?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value)
  return plain ? value : `=?base64?${Buffer.from(value).toString('base64')}?=`
}

/** 参数定义里标了 x-mcp-header 的参数；只沿 properties 一层层找，没给值或值为 null 的不带。 */
function* annotated(schema: unknown, value: unknown): Generator<[string, string]> {
  if (!object(schema) || !object(schema.properties) || !object(value)) return
  for (const [key, child] of Object.entries(schema.properties)) {
    const item = Object.hasOwn(value, key) ? value[key] : undefined
    if (!object(child) || item === undefined || item === null) continue
    const name = child['x-mcp-header']
    const primitive = typeof item === 'string' || typeof item === 'boolean' || Number.isSafeInteger(item)
    if (typeof name === 'string' && FIELD_NAME.test(name) && primitive) yield [`mcp-param-${name.toLowerCase()}`, encode(String(item))]
    yield* annotated(child, item)
  }
}

export function mcpHeaders(message: unknown, toolSchema?: (tool: string) => unknown): Record<string, string> {
  if (!object(message) || !object(message.params) || !object(message.params._meta)) return {}
  const { method, params } = message
  const version = (params._meta as Record<string, unknown>)[VERSION_KEY]
  if (typeof version !== 'string' || typeof method !== 'string' || !VISIBLE.test(version) || !VISIBLE.test(method)) return {}
  const source = NAMED.get(method)
  const name = source === undefined ? undefined : params[source]
  return {
    'mcp-protocol-version': version,
    'mcp-method': method,
    ...(typeof name === 'string' ? { 'mcp-name': encode(name) } : {}),
    ...(method === 'tools/call' && typeof name === 'string' ? Object.fromEntries(annotated(toolSchema?.(name), params.arguments)) : {}),
  }
}
