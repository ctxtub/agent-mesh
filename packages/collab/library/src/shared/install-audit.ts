import type { Store } from '@agent-mesh/store'

type InstallTarget = { name: string; targetNodeId: string; targetAgentId: string; targetPath: string }
type Reason = 'deleted' | 'scope-mismatch' | 'agent-removed'

export function auditInstall(
  store: Store,
  table: string,
  ref: string,
  target: InstallTarget,
  change: { version: string; reinstall?: boolean } | { reason: Reason },
): void {
  if ('reason' in change) {
    store.audit(table, ref, 'undistribute', { ...target, reason: change.reason, status: 'removed' })
  } else {
    const { name, ...location } = target
    store.audit(table, ref, 'distribute', {
      name,
      version: change.version,
      ...location,
      status: 'synced',
      ...(change.reinstall ? { reinstall: true } : {}),
    })
  }
}
