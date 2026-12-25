// Agent、系统角色的头像：品牌图标、角色图标，认不出的用中性的机器人图标。
import { Bot, BotMessageSquare, HardDrive, RefreshCw, Shield, Terminal } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { agentHostIndex, subscribeAgentHosts } from '../lib/agent-host-store.js'
import { iconOf } from '../lib/agent-hosts.js'
import { nodeColor, nodeIdentity } from '../lib/api.js'
import { ASSISTANT, AUTO_SYNC, LOCAL_CALLER, OPERATOR } from '../lib/roles.js'
import { NodeDeviceIcon } from './NodeRef.jsx'

const ROLE_ICONS = new Map([
  [ASSISTANT, BotMessageSquare],
  [OPERATOR, Shield],
  [AUTO_SYNC, RefreshCw],
  [LOCAL_CALLER, Terminal],
  ['节点副本', HardDrive],
])

// 用图片地址而不是内联 SVG，避免多个图标的渐变 ID 串色。
const ICON_URLS = import.meta.glob('../icons/*.svg', { eager: true, query: '?url', import: 'default' })

function BrandIcon({ file }) {
  const url = ICON_URLS[`../icons/${file}`]
  // 单色图标用蒙版上色，深浅两种主题都看得清。
  return file.endsWith('-color.svg') ? <img src={url} alt="" /> : <span className="av-mono" style={{ maskImage: `url("${url}")` }} aria-hidden="true" />
}

// hideNode：node 只用于查宿主，不画节点角标。
export default function Avatar({ agent = '', node = '', hideNode = false, size = 'md', title }) {
  const a = String(agent || '').trim()
  const n = !hideNode && node ? nodeIdentity(node).alias : ''
  const hosts = useSyncExternalStore(subscribeAgentHosts, agentHostIndex)
  const file = iconOf(hosts, node, agent)
  const Icon = ROLE_ICONS.get(a) ?? Bot
  const tip = title ?? (a && n ? `${a}@${n}` : a || n || '')

  return (
    <span className={size === 'md' ? 'av' : `av ${size}`} title={tip} role="img" aria-label={tip || undefined} aria-hidden={!tip || undefined}>
      {file ? <BrandIcon file={file} /> : <Icon className="av-role" aria-hidden="true" />}
      {n ? (
        <span className={`av-node node-color-${nodeColor(node)}`} aria-hidden="true">
          <NodeDeviceIcon node={node} />
        </span>
      ) : null}
    </span>
  )
}
