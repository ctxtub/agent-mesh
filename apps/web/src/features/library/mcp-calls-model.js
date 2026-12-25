import { clampPage, pageCount } from '../../lib/pager-model.js'

const reasons = {
  'not-available': '不在授权范围',
  'login-required': '需要登录',
  unauthorized: '认证失败',
  'http-error': '上游 HTTP 错误',
  timeout: '请求超时',
  canceled: '调用方已取消',
  'too-large': '响应过大',
  'bad-response': '响应格式错误',
  internal: '内部错误',
  'tool-not-allowed': '工具策略不允许',
  'tool-error': '工具报错',
  'rpc-error': 'JSON-RPC 错误',
}

const callReason = (row) => reasons[row.reason] ?? '—'

/** 调用结果 → call 域的状态值与文案；失败写出原因和错误码。 */
export function callOutcome(row) {
  if (row.outcome === 'ok' || row.outcome === 'denied') return { value: row.outcome }
  if (row.outcome === 'tool-error') return { value: 'failed', label: '工具报错' }
  const code = row.reason === 'http-error' ? row.httpStatus : row.outcome === 'rpc-error' ? row.errorCode : null
  return { value: 'failed', label: `${callReason(row)}${code == null ? '' : ` ${code}`}` }
}

/** 没有成功时的完整原因，成功时为空。 */
export function callFailure(row) {
  if (row.outcome === 'ok') return ''
  const codes = [row.errorCode == null ? '' : `错误码 ${row.errorCode}`, row.httpStatus == null ? '' : `HTTP ${row.httpStatus}`]
  return [reasons[row.reason] ?? (row.outcome === 'tool-error' ? '工具报错' : '没有记下原因'), ...codes].filter(Boolean).join(' · ')
}

export function callTool({ method, tool }) {
  if (method === 'initialize') return '初始化'
  if (method === 'tools/list') return '列出工具'
  return tool ?? method
}

export const hasCalls = (mcp) => !mcp.builtin && mcp.transport === 'http' && ['env', 'oauth'].includes(mcp.auth)
export const callPage = (page, total, size) => clampPage(page, pageCount(total, size))

export function callParams(name, { agent, tool, days = 7, failed, all, page = 1, size = 50 } = {}) {
  return {
    name,
    ...(agent ? { agent } : {}),
    ...(tool ? { tool } : {}),
    ...(failed ? { outcome: 'failed-only' } : {}),
    method: all ? 'all' : 'tools/call',
    days,
    offset: (page - 1) * size,
    limit: size,
  }
}
