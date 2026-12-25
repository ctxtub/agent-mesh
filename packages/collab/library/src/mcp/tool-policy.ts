/**
 * MCP 工具的允许与禁止名单，只对认证转发的 MCP 生效，因为只有这部分流量经过守护。
 * 不允许的工具不出现在 tools/list，调用也不发往上游；名称精确匹配，两边都有时以禁止为准。
 */
import { TOOL_NAME } from '@agent-mesh/contracts/mcp-config'
import { ensure, object } from '@agent-mesh/kernel/errors'

export type ToolPolicy = { allow?: string[]; deny?: string[] }

const MAX_NAMES = 256
const TOOL_DENIED = -32601

function names(value: unknown, field: string): string[] {
  ensure(
    Array.isArray(value) && value.length <= MAX_NAMES && value.every((n) => typeof n === 'string' && TOOL_NAME.test(n)),
    `Invalid tools.${field}: use an array of tool names`,
    -32602,
  )
  return [...new Set(value as string[])]
}

export function parseToolPolicy(value: unknown): ToolPolicy {
  ensure(object(value), 'tools must be an object with allow and/or deny', -32602)
  const o = value as Record<string, unknown>
  ensure(
    Object.keys(o).every((key) => key === 'allow' || key === 'deny'),
    'tools accepts only allow and deny',
    -32602,
  )
  ensure(o.allow !== undefined || o.deny !== undefined, 'tools needs allow or deny', -32602)
  return {
    ...(o.allow !== undefined ? { allow: names(o.allow, 'allow') } : {}),
    ...(o.deny !== undefined ? { deny: names(o.deny, 'deny') } : {}),
  }
}

export function toolAllowed(policy: ToolPolicy | undefined, name: unknown): boolean {
  if (!policy) return true
  if (typeof name !== 'string') return false
  if (policy.deny?.includes(name)) return false
  return !policy.allow || policy.allow.includes(name)
}

export function filterTools<T extends { name?: unknown }>(policy: ToolPolicy | undefined, tools: T[]): T[] {
  return policy ? tools.filter((tool) => toolAllowed(policy, tool?.name)) : tools
}

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: { name?: unknown }; result?: unknown }
type Result = { tools?: unknown }
const isObject = (v: unknown): v is Rpc => typeof v === 'object' && v !== null && !Array.isArray(v)

export type Screened = {
  /** 交给上游的消息；undefined 表示整条都被拦下，不必发往上游。 */
  forward: unknown
  /** 被拦下的 tools/call 的本地错误回复。 */
  denied: unknown[]
  /** 本次请求里 tools/list 的 id，用来过滤对应回复。 */
  listIds: unknown[]
}

/** 检查宿主发来的消息（单条或批量）。 */
export function screenRequest(policy: ToolPolicy | undefined, message: unknown): Screened {
  const batch = Array.isArray(message)
  const items = batch ? (message as unknown[]) : [message]
  const forward: unknown[] = []
  const denied: unknown[] = []
  const listIds: unknown[] = []
  for (const item of items) {
    if (policy && isObject(item) && item.method === 'tools/call' && !toolAllowed(policy, item.params?.name)) {
      if (item.id !== undefined) {
        const tool = typeof item.params?.name === 'string' ? item.params.name : ''
        denied.push({ jsonrpc: '2.0', id: item.id, error: { code: TOOL_DENIED, message: `Tool ${tool} is not allowed by the MCP library policy` } })
      }
      continue
    }
    if (policy && isObject(item) && item.method === 'tools/list' && item.id !== undefined) listIds.push(item.id)
    forward.push(item)
  }
  if (!forward.length) return { forward: undefined, denied, listIds }
  return { forward: batch ? forward : forward[0], denied, listIds }
}

/** 过滤上游回复里对应 tools/list 请求的工具列表。 */
export function screenReplies(policy: ToolPolicy | undefined, listIds: unknown[], messages: unknown[]): unknown[] {
  if (!policy || !listIds.length) return messages
  return messages.map((m) => {
    if (!isObject(m) || !listIds.includes(m.id)) return m
    const result = m.result as Result | undefined
    if (!result || typeof result !== 'object' || !Array.isArray(result.tools)) return m
    return { ...m, result: { ...result, tools: filterTools(policy, result.tools) } }
  })
}
