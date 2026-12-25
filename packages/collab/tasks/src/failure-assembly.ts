/** 任务失败说明（status.message）的统一组装：驱动只交回正文与宿主原话，格式、脱敏与截断只在这里。 */
import { Buffer } from 'node:buffer'
import { truncateUtf8 } from '@agent-mesh/kernel/redact'

export const FAILURE_MESSAGE_MAX_BYTES = 8192
const HOST_ERROR_MAX_BYTES = 2048
export const FAILURE_TRUNCATION_POINTER = '\n[truncated: failure text exceeds 8192 bytes; see the task transcript]'

export interface FailureMessageParams {
  agent: string
  hostError?: string
  runtimeSessionId?: string
  text?: string
  safe?: (text: unknown) => string
}

/**
 * 组装任务失败说明：
 * <agentId> failed: <hostError；没有就写 "the host returned no error detail">
 * Host session: <runtimeSessionId>        ← 已知时才写
 *
 * Output before failure:
 * <text>                                  ← text 非空时才写
 */
export function assembleFailureMessage(params: FailureMessageParams): { message: string; hostError?: string } {
  const safeFn = params.safe ?? ((v: unknown) => String(v ?? ''))
  const cleanHostError =
    params.hostError !== undefined && params.hostError !== null && params.hostError !== ''
      ? truncateUtf8(safeFn(params.hostError), HOST_ERROR_MAX_BYTES).text
      : undefined

  let message = `${params.agent} failed: ${cleanHostError ?? 'the host returned no error detail'}`
  if (params.runtimeSessionId) {
    message += `\nHost session: ${params.runtimeSessionId}`
  }
  if (params.text) {
    message += `\n\nOutput before failure:\n${params.text}`
  }

  if (Buffer.byteLength(message, 'utf8') > FAILURE_MESSAGE_MAX_BYTES) {
    const budget = FAILURE_MESSAGE_MAX_BYTES - Buffer.byteLength(FAILURE_TRUNCATION_POINTER, 'utf8')
    message = truncateUtf8(message, budget).text + FAILURE_TRUNCATION_POINTER
  }

  return { message, hostError: cleanHostError }
}
