/** 一次派发在存储里的身份：当前派发的判定、宿主回执的保存与占用释放。 */
import type { CancelIntent, DispatchOperation, DispatchReceipt } from '@agent-mesh/contracts/driver'
import { terminal } from '@agent-mesh/kernel/a2a'
import { ensure, str } from '@agent-mesh/kernel/errors'
import type { Store } from '@agent-mesh/store'
import type { Loose, TaskRow } from './engine.ts'

export type DispatchAttempt = Loose & {
  id: string
  taskId: string
  bindingId: string
  epoch: number
  text: string
  phase: string
  reconcilable: true
  operation?: DispatchOperation
  receipt?: DispatchReceipt
  cancelIntent?: CancelIntent
}

/** binding.epoch 也含已排队轮次，当前派发由独立指针确定。 */
export function currentDispatch(store: Store, expected: DispatchAttempt) {
  const attempt = store.get('attempts', expected.id) as DispatchAttempt | undefined
  const binding = store.get('bindings', expected.bindingId) as Loose | undefined
  const row = store.task(expected.taskId) as TaskRow | undefined
  if (
    attempt?.reconcilable &&
    attempt.epoch === expected.epoch &&
    attempt.taskId === expected.taskId &&
    attempt.bindingId === expected.bindingId &&
    ['starting', 'running', 'unknown'].includes(attempt.phase) &&
    binding?.activeExecutionId === attempt.id &&
    binding.epoch >= attempt.epoch &&
    row &&
    row.binding === binding.id &&
    !terminal(row.state)
  ) {
    return { attempt, binding, row }
  }
}

export function saveDispatchReceipt(store: Store, current: NonNullable<ReturnType<typeof currentDispatch>>, receipt: DispatchReceipt): void {
  str(receipt.runtimeSessionId, 'runtimeSessionId', 256)
  if (receipt.runtimeTurnId !== undefined) str(receipt.runtimeTurnId, 'runtimeTurnId', 256)
  // The driver must verify any change of the receipt's turn identity before reporting it.
  const { attempt, binding } = current
  const operation = attempt.operation
  ensure(operation !== undefined, 'Dispatch intent is missing', -32006)
  const knownSession = attempt.receipt?.runtimeSessionId ?? operation?.runtimeSessionId
  ensure(knownSession === undefined || knownSession === receipt.runtimeSessionId, 'Dispatch session identity changed', -32006)
  attempt.receipt = receipt
  binding.runtimeSessionId = receipt.runtimeSessionId
  store.put('attempts', attempt.id, attempt)
  store.put('bindings', binding.id, binding)
}

export function releaseDispatch(store: Store, binding: Loose): void {
  delete binding.activeExecutionId
  store.put('bindings', binding.id, binding)
}
