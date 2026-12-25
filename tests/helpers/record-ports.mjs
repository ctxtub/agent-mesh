/** 台账的委派作用域，以及读通知、委派回执和审批记录的端口：后几样用各插件的真实类接到同一个库。 */

import { Inbox } from '../../packages/collab/delegation/lib/inbox.js'
import { Escalations } from '../../packages/collab/notify/lib/escalation.js'
import { Notices } from '../../packages/collab/notify/lib/notices.js'
import { Approvals } from '../../packages/collab/tasks/lib/approvals.js'

/** 急事由用例自己推进助理去说，不自动叫醒。fallback 是兜底的发送函数，给了才有三分钟时限。 */
export function recordPorts(store, { now = Date.now, fallback } = {}) {
  const notices = new Notices(store, now, (notice) => escalations.mark(notice))
  const report = (error) => {
    throw error
  }
  const escalations = new Escalations({ notices, now, report, closed: () => store.closed, ...(fallback ? { fallback } : {}) })
  escalations.attend({ able: () => true, wake: () => {} })
  const inbox = new Inbox(store)
  const approvals = new Approvals({ store })
  return {
    store,
    scope: 'assistant',
    // 委派里没有这次派发的记录，重启对账只能保持待核对；要测其他结果的用例自己替换。
    lookup: () => ({ status: 'missing' }),
    notices,
    escalations,
    sourceName: (source) => source,
    receipts: () => inbox.unread('assistant').map((r) => ({ ...r, task: store.get('delegations', r.delegationId)?.task })),
    approvalClosed: (id) => approvals.closed(id),
  }
}
