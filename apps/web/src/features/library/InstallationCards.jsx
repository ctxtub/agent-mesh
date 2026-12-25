// 安装情况：每个节点一张卡片，一行一个 Agent。
import Avatar from '../../components/Avatar.jsx'
import { EmptyCard, Rows } from '../../components/DetailKit.jsx'
import InstallState from '../../components/InstallState.jsx'
import NodeRef from '../../components/NodeRef.jsx'
import { fmtRelative, fmtTime } from '../../lib/format.js'
import { agentOwners, groupOwnersByNode } from '../../model/library-model.js'

export default function InstallationCards({ owners, callers, empty }) {
  const groups = groupOwnersByNode(owners)
  return groups.length === 0 ? (
    <EmptyCard>{empty}</EmptyCard>
  ) : (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,310px),1fr))] gap-3">
      {groups.map((g) => (
        <Rows key={g.node}>
          <div className="flex min-h-11 items-center px-4 py-2">
            <NodeRef node={g.node} size="md" />
            <span className="ml-auto text-ui-caption text-muted-foreground tabular-nums">{agentOwners(g.agents).length} 个</span>
          </div>
          {g.agents.map((o) => (
            <div className="flex min-h-11 items-center gap-2 px-4 py-2 text-ui" key={o.key}>
              <Avatar agent={o.agent} node={o.node} hideNode size="sm" title={`${o.agent}@${o.node}`} />
              <span className="min-w-0 flex-1 truncate">
                {o.agent}
                {callers?.has(o.key) && <small className="ml-1.5 text-muted-foreground">调用方</small>}
              </span>
              <InstallState {...o} />
              <span className="min-w-14 text-right text-ui-caption whitespace-nowrap text-muted-foreground tabular-nums" title={fmtTime(o.distributedAt)}>
                {o.distributedAt ? fmtRelative(o.distributedAt) : ''}
              </span>
            </div>
          ))}
        </Rows>
      ))}
    </div>
  )
}
