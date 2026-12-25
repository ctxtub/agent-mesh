import AgentRef from '../../components/AgentRef.jsx'
import NodeRef from '../../components/NodeRef.jsx'
import Status from '../../components/Status.jsx'
import { installationTags } from '../../model/library-model.js'

export default function InstallationTags({ row, hosts }) {
  const { groups, failed } = installationTags(row, hosts)
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-ui-caption text-muted-foreground">
      {groups.length === 0 && failed === 0 && <span className="opacity-70">尚无 Agent</span>}
      {groups.flatMap(({ node, agents }) =>
        agents.length
          ? agents.map((o) => <AgentRef key={o.key} agent={o.agent} node={node} display="icon" />)
          : [<NodeRef key={node} node={node} display="icon" />],
      )}
      {failed > 0 && <Status domain="install" value="failed" label={`${failed} 个安装失败`} title="" />}
    </div>
  )
}
