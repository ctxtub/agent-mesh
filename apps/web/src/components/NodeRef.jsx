// 节点标识。行内是 24px 图标加别名，和 AgentRef 同一种写法；size="md" 是标题用的胶囊；variant="plain" 只有图标和字，用在节点选择器里。
import { Laptop, Monitor, Network, Server } from 'lucide-react'
import { nodeColor, nodeDevice, nodeIdentity, refShortName } from '../lib/api.js'
import CompactRef from './CompactRef.jsx'

const DEVICE_ICONS = { server: Server, desktop: Monitor, laptop: Laptop }

export function NodeDeviceIcon({ node }) {
  const Icon = DEVICE_ICONS[nodeDevice(node)] ?? Network
  return <Icon className="node-device-icon shrink-0 text-current" aria-hidden="true" />
}

export default function NodeRef({ node, title, display, size, variant }) {
  const { alias, id } = nodeIdentity(node)
  const label = title ?? (id || alias)
  const tone = `node-color-${nodeColor(node)}`
  if (size !== 'md' && !variant) {
    const icon = (
      <span className={`av sm av-device ${tone}`} aria-hidden="true">
        <NodeDeviceIcon node={node} />
      </span>
    )
    return <CompactRef display={display} label={label} icon={icon} name={refShortName(node)} />
  }
  return (
    <span className={`node-ref ${tone}${variant ? '' : ' ref-badge'}`} data-size={size} data-variant={variant} title={label}>
      <NodeDeviceIcon node={node} />
      <span className="min-w-0 truncate">{alias}</span>
    </span>
  )
}
