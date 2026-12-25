// 技能变更页：三节点技能审计合并成「变更」列表（合并规则见 changes-model.js），只给人看，不展示原始记录。
// 工具条：动作分类（全部 / 写入 / 下发 / 删除）。页码分页（page/size 写在 hash 查询参数）；首次每节点取 200 条，
// 翻到已取数据的末页，或者筛选后不满一页时，按节点 before 游标接着取（总数显示 N+）；
// 首页每 30 秒静默换新，不改变当前页。
import { useEffect, useState } from 'react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import AgentRef from '../../components/AgentRef.jsx'
import DataTable from '../../components/DataTable.jsx'
import { Chip, DrawerTitle, EmptyCard, PropRow, Section, Timeline } from '../../components/DetailKit.jsx'
import Drawer from '../../components/Drawer.jsx'
import MeshError from '../../components/MeshError.jsx'
import NodeRef from '../../components/NodeRef.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Pager from '../../components/Pager.jsx'
import RowButton from '../../components/RowButton.jsx'
import Status from '../../components/Status.jsx'
import { useHashQuery } from '../../hooks/useHashQuery.js'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { useMobileLayout } from '../../hooks/useMobileLayout.js'
import { useMorePages, useRecordPages } from '../../hooks/useRecordPages.js'
import { agentRefParts, meshValue } from '../../lib/api.js'
import { budgetNotice } from '../../lib/byte-budget.js'
import { fmtBytes, fmtClock, fmtPath, fmtRelative, fmtSpan, fmtTime, timeMs } from '../../lib/format.js'
import { readPager, writePager } from '../../lib/pager-model.js'
import { AUTO_SYNC, OPERATOR } from '../../lib/roles.js'
import { changeInScope, scopeKeys } from '../../model/scope.js'
import { buildChanges, CATEGORIES, filterChanges, kindLabel, reasonText } from './changes-model.js'

function Operator({ e, display = 'adaptive' }) {
  if (e.operator) return <AgentRef display={display} {...agentRefParts(e.operator.agentId, e.mesh)} />
  const sync = e.category === 'distribute'
  return <AgentRef display={display} node={e.mesh} agent={sync ? AUTO_SYNC : OPERATOR} />
}

const COLUMNS = [
  {
    key: 'at',
    label: '时间',
    width: '12%',
    render: (e) => (
      <span className="fmt text-muted-foreground tabular-nums" title={fmtTime(e.at)}>
        {fmtRelative(e.at)}
      </span>
    ),
  },
  {
    key: 'skill',
    label: '技能',
    width: '18%',
    ellip: true,
    render: (e) => (
      <b className="font-semibold" title={e.skill}>
        {e.skill}
      </b>
    ),
  },
  {
    key: 'text',
    label: '变更内容',
    width: '40%',
    render: (e) => (
      <span className="change-what">
        <Status domain="changeKind" value={e.kind} />
        <span className="change-text">{e.text}</span>
      </span>
    ),
  },
  { key: 'operator', label: '操作者', width: '18%', render: (e) => <Operator e={e} /> },
  { key: 'node', label: '存储节点', width: '12%', render: (e) => (e.mesh ? <NodeRef display="adaptive" node={e.mesh} /> : '—') },
]

const sizeText = (e) => (e.files != null ? `${e.files} 个文件${e.bytes != null ? ` · ${fmtBytes(e.bytes)}` : ''}` : null)

const RESULT_COLUMNS = [
  { key: 'target', label: '目标', width: '32%', render: (r) => <AgentRef node={r.node} agent={r.agent} /> },
  {
    key: 'folder',
    label: '安装目录',
    width: '38%',
    ellip: true,
    render: (r) => (
      <span className="font-mono text-ui-caption text-muted-foreground" title={r.path || undefined}>
        {fmtPath(r.folder) || '—'}
      </span>
    ),
  },
  {
    key: 'status',
    label: '结果',
    width: '30%',
    render: (r) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        <Status domain="changeResult" value={r.status} title="" />
        {r.reason ? <span className="text-ui-caption text-muted-foreground">{reasonText(r.reason)}</span> : null}
      </span>
    ),
  },
]

const FIRST_LIMIT = 200
const MORE_LIMIT = 1000

// 过滤状态跨导航保留
let persisted = { category: 'all' }

export default function Changes({ mesh }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  const [filter, setFilterState] = useState(() => ({ ...persisted }))
  const [params, updateQuery] = useHashQuery()
  const setFilter = (patch) => {
    setFilterState((f) => {
      persisted = { ...f, ...patch }
      return persisted
    })
    updateQuery(writePager(params, { size: readPager(params).size })) // 筛选变化回第 1 页
  }
  // 写入只在中心库记一次、下发由各节点各记：始终读全部节点合成变更，顶栏节点只作筛选
  const { meshes, settled, error } = useMeshes('audit', { domain: 'skill', limit: FIRST_LIMIT }, 'all', tick, { progressive: false })
  return (
    <>
      {!settled ? (
        <PageLoading />
      ) : error && meshes.length === 0 ? (
        <div className="notice error">{error}</div>
      ) : (
        <>
          <div className="toolbar">
            <Tabs value={filter.category} onValueChange={(key) => setFilter({ category: key })}>
              <TabsList>
                {CATEGORIES.map(([key, label]) => (
                  <TabsTrigger key={key} value={key} className="flex-none px-4 text-ui">
                    {label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          <MeshError meshes={meshes} />
          <ChangesTable key={mesh} meshes={meshes} scope={scopeKeys(meshes, mesh)} filter={filter} params={params} updateQuery={updateQuery} />
        </>
      )}
    </>
  )
}

function ChangeCards({ rows, onOpen }) {
  if (!rows.length) return <EmptyCard>暂无技能变更</EmptyCard>
  return (
    <ul className="record-cards">
      {rows.map((e) => (
        <li key={e.key}>
          <RowButton className="record-card" onClick={() => onOpen(e)}>
            <span className="record-card-row">
              <b className="record-card-line font-semibold">{e.skill}</b>
              <time className="record-card-time" title={fmtTime(e.at)}>
                {fmtRelative(e.at)}
              </time>
            </span>
            <span className="record-card-row">
              <Status domain="changeKind" value={e.kind} />
              <span className="record-card-task">{e.text}</span>
            </span>
            <span className="record-card-row text-ui">
              <Operator e={e} />
              <span className="meta-dot shrink-0 text-muted-foreground">存储节点</span>
              {e.mesh ? <NodeRef display="adaptive" node={e.mesh} /> : '—'}
            </span>
          </RowButton>
        </li>
      ))}
    </ul>
  )
}

function ChangesTable({ meshes, scope, filter, params, updateQuery }) {
  const mobile = useMobileLayout()
  const okMeshes = meshes.filter((m) => m.ok)
  const { extra, failed, loadMore } = useMorePages('audit')
  // 首页会换新，后面的页只取一次：取到过的都按编号留着，中间才不会缺。
  const [seen] = useState(() => new Map())
  const [detail, setDetail] = useState(null)

  const nodes = okMeshes.map((m) => {
    const v = meshValue(m)
    const pages = [m.result, ...(extra[v] ?? [])]
    for (const r of pages.flatMap((page) => page?.items ?? [])) seen.set(`${v}:${r.seq}`, { ...r, _key: `${v}:${r.seq}`, _mesh: m, _node: v })
    const last = pages[pages.length - 1]
    const items = last?.items ?? []
    const cursor = last?.truncated ? last.nextCursor : items.at(-1)?.seq
    return {
      m,
      v,
      pages,
      cursor,
      canMore: items.length > 0 && (items.length >= (pages.length === 1 ? FIRST_LIMIT : MORE_LIMIT) || Boolean(last?.truncated)) && cursor != null,
    }
  })
  const rows = [...seen.values()].sort((a, b) => timeMs(b.at) - timeMs(a.at) || b.seq - a.seq)
  const changes = buildChanges(rows).filter((e) => changeInScope(scope, e))
  const filtered = filterChanges(changes, filter)
  const more = nodes.filter((n) => n.canMore)
  const loadOlder = () => loadMore(more.map((n) => ({ node: n.v, params: { domain: 'skill', before: Number(n.cursor), limit: MORE_LIMIT } })))
  const { topRef, shown, pager } = useRecordPages(filtered, [params, updateQuery], loadOlder)
  // 筛选后不满一页时接着取更早的，直到满一页或取完
  const short = more.length > 0 && !failed && filtered.length < pager.size
  // biome-ignore lint/correctness/useExhaustiveDependencies: 每取回一批再看一次够不够
  useEffect(() => {
    if (short) loadOlder()
  }, [short, rows.length])

  const open = (e) => {
    if (String(window.getSelection())) return
    setDetail(e)
  }

  const notices = nodes.flatMap((n) =>
    n.pages.flatMap((page) => (page?.truncated ? [{ key: `${n.v}:${page.items?.[0]?.seq}`, m: n.m, returned: page.truncated.returned }] : [])),
  )

  return (
    <>
      {notices.map((n) => (
        <div key={n.key} className="notice budget">
          <NodeRef size="md" node={n.m} /> {budgetNotice(n.returned)}
        </div>
      ))}
      <div ref={topRef} />
      {short && !shown.length ? (
        <PageLoading inline />
      ) : (
        <>
          {mobile ? (
            <ChangeCards rows={shown} onOpen={open} />
          ) : (
            <DataTable columns={COLUMNS} fixed rows={shown} rowKey={(e) => e.key} onRowClick={open} emptyText="暂无技能变更" />
          )}
          <Pager {...pager} more={more.length > 0} />
        </>
      )}
      {failed ? <div className="notice error">后面的记录没有取到，请稍后重试</div> : null}
      <Drawer
        open={Boolean(detail)}
        onClose={() => setDetail(null)}
        label={detail ? `${detail.skill} ${kindLabel(detail)}` : undefined}
        head={
          detail ? (
            <DrawerTitle title={detail.skill} at={detail.at}>
              <Status domain="changeKind" value={detail.kind} title="" />
              {detail.version ? <Chip>v{detail.version}</Chip> : null}
              <Operator e={detail} display="short" />
            </DrawerTitle>
          ) : null
        }
      >
        {detail && (
          <>
            <Section>
              <PropRow label="时间" value={fmtSpan(detail.at)} />
              <PropRow label="内容" value={sizeText(detail)} />
              <PropRow label="存储节点" value={detail.mesh ? <NodeRef node={detail.mesh} /> : null} />
              {detail.kind === 'delete' ? null : (
                <PropRow label="技能" value={detail.skill} href={`#/skills?skill=${encodeURIComponent(detail.skill)}`} onClick={() => setDetail(null)} />
              )}
            </Section>
            {detail.members?.length > 1 && (
              <Section title="连续更新" count={detail.members.length}>
                <Timeline
                  items={detail.members.map((m) => ({
                    key: m.key,
                    tone: 'run',
                    text: m.version ? `更新到 v${m.version}` : '更新',
                    sub: sizeText(m),
                    time: fmtClock(m.at),
                  }))}
                />
              </Section>
            )}
            {detail.results.length > 0 && (
              <Section title="下发结果" count={detail.results.length}>
                <DataTable columns={RESULT_COLUMNS} rows={detail.results} rowKey={(r) => r.key} embedded fixed />
              </Section>
            )}
          </>
        )}
      </Drawer>
    </>
  )
}
