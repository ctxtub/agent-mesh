import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import AgentRef from '../../components/AgentRef.jsx'
import DataTable from '../../components/DataTable.jsx'
import { BlockRow, Cell, DrawerTitle, EmptyCard, PropRow, Section } from '../../components/DetailKit.jsx'
import Drawer from '../../components/Drawer.jsx'
import MeshError from '../../components/MeshError.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Pager from '../../components/Pager.jsx'
import Status from '../../components/Status.jsx'
import Tag from '../../components/Tag.jsx'
import Version from '../../components/Version.jsx'
import { useMeshes } from '../../hooks/useMeshes.js'
import { agentRefParts } from '../../lib/api.js'
import { fmtBytes, fmtClock, fmtLatency, fmtSpan, fmtStamp } from '../../lib/format.js'
import { callFailure, callOutcome, callPage, callParams, callTool } from './mcp-calls-model.js'

const ALL = '*'

function Outcome({ row }) {
  return <Status domain="call" title="" {...callOutcome(row)} />
}

function CallDetails({ row, onClose }) {
  const failure = callFailure(row)
  return (
    <Drawer
      open
      onClose={onClose}
      label={`${row.mcp.name} ${callTool(row)}`}
      head={
        <DrawerTitle title={callTool(row)} at={row.at}>
          <Outcome row={row} />
          <AgentRef node={row.caller.node} agent={row.caller.agent} />
        </DrawerTitle>
      }
    >
      <Section>
        <PropRow label="时间" value={fmtSpan(row.at)} />
        <PropRow label="用时" value={fmtLatency(row.durationMs)} />
        <PropRow
          label="MCP"
          value={
            <span className="inline-flex items-center gap-1.5">
              {row.mcp.name}
              <Version value={row.mcp.version} />
            </span>
          }
        />
        <PropRow label="发出" value={row.argsBytes == null ? null : fmtBytes(row.argsBytes)} />
        <PropRow label="返回" value={row.resultBytes == null ? null : fmtBytes(row.resultBytes)} />
        <PropRow label="登录续期" value={row.retried ? '续期后重试过一次' : null} />
        <BlockRow label="用到的参数">
          {row.argKeys?.length ? (
            <span className="flex flex-wrap gap-1.5">
              {row.argKeys.map((key) => (
                <Tag key={key}>{key}</Tag>
              ))}
            </span>
          ) : null}
        </BlockRow>
      </Section>
      {failure ? (
        <Section title="失败原因" tone="bad">
          <Cell className="text-bad">{failure}</Cell>
        </Section>
      ) : null}
    </Drawer>
  )
}

const CALL_COLUMNS = [
  { key: 'at', label: '时间', nowrap: true, render: (row) => <span title={fmtStamp(row.at)}>{fmtClock(row.at)}</span> },
  { key: 'caller', label: 'Agent', render: (row) => <AgentRef display="adaptive" node={row.caller.node} agent={row.caller.agent} /> },
  { key: 'tool', label: '工具', width: '34%', ellip: true, render: (row) => <span title={callTool(row)}>{callTool(row)}</span> },
  { key: 'outcome', label: '结果', nowrap: true, render: (row) => <Outcome row={row} /> },
  { key: 'durationMs', label: '耗时', nowrap: true, render: (row) => fmtLatency(row.durationMs) },
]

export default function McpCalls({ detail, mesh, tick }) {
  const [filters, setFilters] = useState({ page: 1, size: 50, days: 7, failed: false, all: false })
  const [selected, select] = useState(null)
  const change = (next) => setFilters((old) => ({ ...old, page: 1, ...next }))
  const { meshes, settled, error } = useMeshes('mcpCalls', callParams(detail.name, filters), mesh, tick)
  const data = meshes.find((m) => m.ok)?.result
  const summary = data?.summary
  const page = data ? callPage(filters.page, data.total, filters.size) : filters.page
  useEffect(() => {
    if (page !== filters.page) setFilters((old) => ({ ...old, page }))
  }, [page, filters.page])
  const tools = [...new Set((detail.tools ?? []).map((tool) => tool.name).filter((name) => typeof name === 'string' && /^[A-Za-z0-9_./-]{1,128}$/.test(name)))]
  return (
    <div className="grid min-w-0 gap-3 p-4">
      <div className="flex min-h-6 flex-wrap items-center gap-2 text-ui-body tabular-nums">
        {summary && (
          <>
            <span>近 24 小时 {summary.count} 次</span>
            <span className="meta-dot">{summary.failed > 0 ? <Badge variant="warn">失败 {summary.failed} 次</Badge> : '失败 0 次'}</span>
            <span className="meta-dot" title={`P95 ${fmtLatency(summary.p95Ms)}`}>
              中位 {fmtLatency(summary.medianMs)}
            </span>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={filters.agent || ALL} onValueChange={(v) => change({ agent: v === ALL ? '' : v })}>
          <SelectTrigger aria-label="调用 Agent" className="max-w-full bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            <SelectItem value={ALL}>全部 Agent</SelectItem>
            {data?.agents.map((ref) => (
              <SelectItem key={ref} value={ref} textValue={ref}>
                <AgentRef display="adaptive" {...agentRefParts(ref)} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={filters.tool || ALL} onValueChange={(v) => change({ tool: v === ALL ? '' : v })}>
          <SelectTrigger aria-label="调用工具" className="max-w-56 bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            <SelectItem value={ALL}>全部工具</SelectItem>
            {tools.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={String(filters.days)} onValueChange={(v) => change({ days: Number(v) })}>
          <SelectTrigger aria-label="调用时间" className="bg-card">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            <SelectItem value="1">近 24 小时</SelectItem>
            <SelectItem value="7">近 7 天</SelectItem>
            <SelectItem value="30">近 30 天</SelectItem>
          </SelectContent>
        </Select>
        {['failed', 'all'].map((key) => (
          <label key={key} htmlFor={`calls-${key}`} className="inline-flex cursor-pointer items-center gap-1.5 px-1 text-ui">
            <Switch id={`calls-${key}`} checked={filters[key]} onCheckedChange={(checked) => change({ [key]: checked })} />
            {key === 'failed' ? '只看失败' : '包含初始化和列表'}
          </label>
        ))}
      </div>
      {error ? <div className="notice error">{error}</div> : <MeshError meshes={meshes} />}
      {!data && !settled && <PageLoading inline />}
      {data && !error && (
        <div className="min-w-0">
          {data.total === 0 ? <EmptyCard>这段时间没有调用</EmptyCard> : <DataTable columns={CALL_COLUMNS} rows={data.items} onRowClick={select} />}
          <Pager total={data.total} page={page} size={filters.size} onPage={(page) => change({ page })} onSize={(size) => change({ size })} />
        </div>
      )}
      {selected && <CallDetails row={selected} onClose={() => select(null)} />}
    </div>
  )
}
