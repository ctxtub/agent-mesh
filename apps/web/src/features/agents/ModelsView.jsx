// 「按模型」视图：跨节点目录合并行，按厂商分组、可用 Agent 胶囊按剩余额度排序。
// 合并、分组、排序全部是 model-catalog.js 纯函数，本文件只渲染。
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import AgentRef from '../../components/AgentRef.jsx'
import GroupedTable from '../../components/GroupedTable.jsx'
import Tag from '../../components/Tag.jsx'
import { agentRefParts } from '../../lib/api.js'
import { fmtPrice, fmtTokens } from '../../lib/format.js'
import { agentsRouteHash } from '../../model/agents-route.js'
import { groupModelCatalog, modelIdName, sortedAgentPills } from '../../model/model-catalog.js'

// 「可用 Agent」胶囊：Agent 组合签（不展示额度）；点击跳该 Agent 抽屉模型标签
function AgentPill({ pill }) {
  const { node, agent } = agentRefParts(pill.key)
  const title = `${agent}@${node} 的模型 ID：${[...new Set(pill.ids.map(modelIdName))].join(', ')}`
  return (
    <a
      className="inline-flex max-w-full items-center gap-1.5 rounded-md text-ui-caption whitespace-nowrap text-foreground no-underline transition-colors hover:bg-brand-soft hover:no-underline"
      href={agentsRouteHash('', { agent: pill.key, tab: 'models' })}
      title={title}
    >
      <AgentRef node={node} agent={agent} />
      {pill.caller && <Tag>只发起任务</Tag>}
    </a>
  )
}

// 价格单元格：有官方报价显示 $输入 / $输出（悬停注明来源），没有如实写「未公开」
export function PriceCell({ pricing, priceSource }) {
  if (!pricing) return <span className="text-ui-caption text-muted-foreground">未公开</span>
  // 官方报价输入输出都是 0：直接写「免费」
  if (pricing.inputUSD === 0 && pricing.outputUSD === 0) return <span title={priceSource ? `官方报价为 0，来源 ${priceSource}` : '官方报价为 0'}>免费</span>
  return (
    <span
      className="mono"
      title={`每百万 token 美元${priceSource ? `，来源 ${priceSource}` : ''}`}
    >{`$${fmtPrice(pricing.inputUSD)} / $${fmtPrice(pricing.outputUSD)}`}</span>
  )
}

export default function ModelsView({ catalog, quotaOf }) {
  // 本地折叠覆盖（未设置时用 collapsedByDefault）
  const [closed, setClosed] = useState(() => new Map())

  const grouped = useMemo(() => groupModelCatalog(catalog), [catalog])

  const COLUMNS = [
    {
      key: '_model',
      label: '模型',
      width: '36%',
      render: (m) => (
        <div className="flex min-w-0 flex-col gap-1">
          <b className="font-semibold">{m.name}</b>
          <div className="mono">{m.id}</div>
          {m.efforts.length ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              <span className="mr-0.5 text-ui-caption text-muted-foreground">推理档位</span>
              {m.efforts.map((e) => (
                <Tag key={e}>{e}</Tag>
              ))}
            </div>
          ) : null}
        </div>
      ),
    },
    { key: '_ctx', label: '上下文', width: '10%', render: (m) => <span className="mono">{fmtTokens(m.contextWindow)}</span> },
    { key: '_price', label: '价格 · 输入 / 输出', width: '18%', render: (m) => <PriceCell pricing={m.pricing} priceSource={m.priceSource} /> },
    {
      key: '_agents',
      label: '模型来源 Agent',
      render: (m) => (
        <span className="flex flex-wrap gap-1.5">
          {sortedAgentPills(m, quotaOf).map((p) => (
            <AgentPill key={p.key} pill={p} />
          ))}
        </span>
      ),
    },
  ]

  const groups = grouped.map((g) => {
    const collapsed = closed.get(g.group) ?? g.collapsedByDefault
    return {
      key: g.group,
      collapsed,
      rows: g.rows,
      onToggle: () => setClosed((s) => new Map(s).set(g.group, !(s.get(g.group) ?? g.collapsedByDefault))),
      head: (
        <span className="grp-head gap-2">
          {collapsed ? <ChevronRight aria-hidden="true" className="size-4 text-subtle" /> : <ChevronDown aria-hidden="true" className="size-4 text-subtle" />}
          <b className="font-semibold">{g.group}</b>
          <span className="text-ui-caption font-normal text-muted-foreground tabular-nums">
            {g.rows.length} 个模型{collapsed && g.collapsedByDefault ? ' · 默认收起' : ''}
          </span>
        </span>
      ),
    }
  })

  return <GroupedTable columns={COLUMNS} groups={groups} rowKey={(m) => m.key} emptyText="没有匹配的模型" className="sticky-head" />
}
