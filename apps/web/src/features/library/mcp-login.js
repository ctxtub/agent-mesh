// OAuth MCP 登录：令牌只在主节点，这里只经手授权链接和跳转地址。
import { postJson } from '../../lib/request.js'

export const mcpLogin = (body, fetchImpl = fetch) => postJson('api/mcp-login', body, { headers: { 'x-agent-mesh-console': 'login' }, fetchImpl })

// 授权链接只允许 https（或回环 http），避免把任意 scheme 渲染成可点链接。
export function safeAuthorizationUrl(value) {
  try {
    const url = new URL(value)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback) ? url.toString() : ''
  } catch {
    return ''
  }
}
