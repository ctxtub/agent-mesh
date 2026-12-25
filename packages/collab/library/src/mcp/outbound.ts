import type { UserNotice } from '@agent-mesh/notify'

/** MCP 认证转发用到的外部操作。fetch 必须拒绝重定向，writePrivate 必须原子写成 0600。 */
export interface McpOutbound {
  fetch(url: string, init: { method: string; headers?: Record<string, string>; body?: string; timeoutMs: number; signal?: AbortSignal }): Promise<Response>
  readBody(response: Response, maxBytes: number): Promise<Buffer>
  writePrivate(path: string, data: string): Promise<void>
  /** 通知用户，返回所用渠道名；没有可用渠道返回 undefined。 */
  notifyUser?(notice: UserNotice): Promise<string | undefined>
}
