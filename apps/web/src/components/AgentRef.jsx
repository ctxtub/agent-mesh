// Agent 标识。行内是 24px 头像加“节点/名字”，size="md" 是标题用的胶囊：左边名字，右边节点。
import { nodeIdentity, refShortName } from '../lib/api.js'
import Avatar from './Avatar.jsx'
import CompactRef from './CompactRef.jsx'
import NodeRef from './NodeRef.jsx'

export default function AgentRef({ node, agent, display, size }) {
  const { alias, id } = nodeIdentity(node)
  const name = typeof agent === 'object' && agent !== null ? (agent.agentId ?? agent.id ?? '—') : String(agent ?? '—')
  const label = node ? `${name}@${id || alias}` : name
  if (size !== 'md') {
    return <CompactRef display={display} label={label} icon={<Avatar agent={name} node={node} size="sm" title="" />} name={refShortName(node, name)} />
  }
  return (
    <span className="agent-ref ref-badge" data-size="md" title={label}>
      <span className="agent-ref-name">
        <Avatar agent={name} node={node} hideNode size="xs" title="" />
        <span className="min-w-0 truncate">{name}</span>
      </span>
      {node ? <NodeRef node={node} size="md" /> : null}
    </span>
  )
}
