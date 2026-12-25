/** 对端任务的观察结果：状态归类、错误能否重试、流式事件是否属于这条委派。 */
import { S, terminal } from '@agent-mesh/kernel/a2a'
import { ensure, MeshError, object } from '@agent-mesh/kernel/errors'

type Loose = Record<string, any>

/** Observation transport failures are retryable; protocol and authorization errors are not. */
export function isTransientObservationError(error: unknown): boolean {
  return (
    !(error instanceof MeshError) ||
    error.code === -32050 ||
    ['PEER_UNREACHABLE', 'PEER_RATE_LIMITED', 'TRANSPORT_ERROR', 'HTTP_ERROR', 'TIMEOUT', 'CONNECTION_LOST'].includes(error.reason as string)
  )
}

export const phase = (state: unknown) =>
  state === S.INPUT_REQUIRED ? 'input-paused' : state === S.AUTH_REQUIRED ? 'auth-paused' : terminal(state) ? 'settled' : 'watching'

/** 事件必须是单一类型，且任务号、上下文与委派记录一致。 */
export function assertObservation(r: Loose, event: Loose) {
  ensure(
    object(event) && ['task', 'statusUpdate', 'artifactUpdate', 'message'].filter((k) => event[k] !== undefined).length === 1,
    'Invalid StreamResponse',
    -32006,
  )
  const e: Loose = event.task ?? event.statusUpdate ?? event.artifactUpdate
  ensure(object(e), 'Unexpected direct message in a task subscription', -32006)
  ensure((event.task ? e.id : e.taskId) === r.remoteTaskId, 'Peer returned wrong task', -32006)
  ensure(!r.remoteContextId || !e.contextId || e.contextId === r.remoteContextId, 'Peer returned wrong context', -32006)
  if (event.task || event.statusUpdate) ensure(Object.values(S).includes(e.status?.state), 'Invalid status event', -32006)
  else ensure(typeof e.artifact?.artifactId === 'string' && Array.isArray(e.artifact.parts), 'Invalid artifact event', -32006)
}
