// 远程执行页：把各节点的 shell 审计合成「谁在哪台机器上做了什么」给人看。
// 正在进行的（有才显示）+ 历史卡片（同一发起方对同一目标的一段连续操作一张卡，卡里一次操作一行）；点一行开详情抽屉。
// 只读；不展示原始记录与会话编号。数据整形全部在 exec-model.js。
import { ArrowRight, Ban, ChevronDown, Download, SquareTerminal, Unplug, Upload } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import AgentRef from '../../components/AgentRef.jsx'
import { BlockRow, Cell, CodeBlock, CopyValue, DrawerTitle, EmptyCard, PropRow, Section } from '../../components/DetailKit.jsx'
import Drawer from '../../components/Drawer.jsx'
import MeshError from '../../components/MeshError.jsx'
import NodeRef from '../../components/NodeRef.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Pager from '../../components/Pager.jsx'
import RowButton from '../../components/RowButton.jsx'
import Status from '../../components/Status.jsx'
import { SURFACE } from '../../components/surface.js'
import { useHashQuery } from '../../hooks/useHashQuery.js'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { useRecordPages } from '../../hooks/useRecordPages.js'
import { meshValue } from '../../lib/api.js'
import { budgetNotice } from '../../lib/byte-budget.js'
import { fmtBytes, fmtClock, fmtDuration, fmtLatency, fmtRelative, fmtSpan, fmtTime, timeMs } from '../../lib/format.js'
import { readPager, writePager } from '../../lib/pager-model.js'
import { OPERATOR } from '../../lib/roles.js'
import { scopeKeys, sessionInScope } from '../../model/scope.js'
import { buildHistory, buildLive, failedOnly, foldRepeats, settledOnly } from './exec-model.js'

/** 谁在操作哪台机器。 */
function Route({ s }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {s.operator || s.agent ? (
        <AgentRef node={s.fromNode} agent={s.operator ? OPERATOR : s.agent} />
      ) : (
        <span className="text-ui-caption text-muted-foreground">—</span>
      )}
      <ArrowRight className="size-3 shrink-0 text-subtle" aria-hidden="true" />
      <NodeRef node={s.node} />
    </span>
  )
}

const ICONS = { exec: SquareTerminal, terminal: SquareTerminal, connect: Unplug, deny: Ban }
const iconOf = ({ type, transfer }) => (transfer ? (transfer.dir === 'pull' ? Download : Upload) : ICONS[type])

const ROW_GRID =
  'grid min-h-11 w-full grid-cols-[88px_minmax(0,1fr)_minmax(0,176px)_64px] items-center gap-x-3 border-t border-row-line px-4 py-2 text-left text-ui max-md:grid-cols-[auto_auto_minmax(0,1fr)] max-md:gap-y-1'

function ActionRow({ a, onOpen }) {
  const Icon = iconOf(a)
  const { transfer: t, reasonText: why } = a
  const took = a.status === 'running' ? Math.max(0, Date.now() - timeMs(a.startedAt)) : a.durationMs
  return (
    <RowButton className={ROW_GRID} onClick={() => onOpen(a.key)}>
      <span className="text-ui-caption text-muted-foreground tabular-nums" title={fmtTime(a.startedAt)}>
        {fmtClock(a.startedAt)}
      </span>
      <span className="flex min-w-0 items-center gap-2 max-md:order-3 max-md:col-span-3">
        <Icon aria-hidden="true" className="size-icon-md shrink-0 text-subtle" />
        {a.type === 'exec' ? (
          <code className="min-w-0 truncate font-mono text-ui-caption text-foreground" title={a.command ?? undefined}>
            {a.title}
          </code>
        ) : (
          <span className="min-w-0 truncate" title={t?.remotePath}>
            {a.title}
            {t ? (
              <span className="ml-2 text-muted-foreground">
                {t.dir === 'pull' ? '从' : '到'} {t.folder}
              </span>
            ) : null}
          </span>
        )}
        {t && t.bytes != null ? <span className="ml-auto shrink-0 text-ui-caption text-muted-foreground tabular-nums">{fmtBytes(t.bytes)}</span> : null}
      </span>
      <span className="flex min-w-0 items-center gap-2 max-md:order-2 max-md:flex-row-reverse">
        <Status domain="call" value={a.status} title="" />
        {why ? (
          <span className="min-w-0 truncate text-ui-caption text-muted-foreground tabular-nums" title={why}>
            {why}
          </span>
        ) : null}
      </span>
      <span className="text-right text-ui-caption whitespace-nowrap text-muted-foreground tabular-nums max-md:order-1 max-md:text-left">
        {took == null ? '' : fmtLatency(took)}
      </span>
    </RowButton>
  )
}

const COUNTS = [
  [['exec'], '条命令'],
  [['transfer'], '个文件'],
  [['terminal'], '次终端'],
  [['connect', 'deny'], '次请求'],
]
const countText = (actions) =>
  COUNTS.map(([types, unit]) => [actions.filter((a) => types.includes(a.type)).length, unit])
    .filter(([count]) => count)
    .map((part) => part.join(' '))
    .join(' · ')

/** 一张卡先显示这么多行。 */
const ROWS = 8
const HEAD = 'flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3'

function SessionCard({ s, onOpen }) {
  const [expanded, setExpanded] = useState(false)
  const toggle = { 'aria-expanded': expanded, onClick: () => setExpanded((v) => !v) }
  const repeated = s.runs.length > 1
  const more = repeated ? 0 : s.actions.length - ROWS
  const chevron = <ChevronDown className={cn('size-icon-sm shrink-0 transition-transform duration-150', expanded && 'rotate-180')} aria-hidden="true" />
  const head = (
    <>
      <Route s={s} />
      {repeated ? (
        <Badge variant="na" size="md">
          重复 {s.runs.length} 次
        </Badge>
      ) : null}
      <span className="ml-auto inline-flex items-center gap-2 text-ui-caption whitespace-nowrap text-muted-foreground tabular-nums">
        <span>{countText(s.actions)}</span>
        <time className="meta-dot" title={fmtTime(s.lastAt)}>
          {fmtRelative(s.lastAt)}
        </time>
        {repeated ? chevron : null}
      </span>
    </>
  )
  const rows = repeated && expanded ? s.runs.flatMap((run) => run.actions) : s.actions.slice(0, more > 0 && !expanded ? ROWS : undefined)
  return (
    <section className={cn(SURFACE, 'overflow-hidden')}>
      {repeated ? (
        <RowButton className={HEAD} {...toggle}>
          {head}
        </RowButton>
      ) : (
        <div className={HEAD}>{head}</div>
      )}
      {rows.map((a) => (
        <ActionRow key={a.key} a={a} onOpen={onOpen} />
      ))}
      {more > 0 ? (
        <RowButton className="flex min-h-11 items-center justify-center gap-1 border-t border-row-line px-4 py-2 text-ui text-muted-foreground" {...toggle}>
          {expanded ? '收起' : `展开其余 ${more} 条`}
          {chevron}
        </RowButton>
      ) : null}
    </section>
  )
}

function LiveCard({ l, onOpen }) {
  return (
    <section className={cn(SURFACE, 'overflow-hidden')}>
      <div className={HEAD}>
        <Route s={l} />
        <span className="ml-auto text-ui-caption text-muted-foreground tabular-nums">
          {[
            l.commands ? `${l.commands} 条命令` : '',
            l.terminals ? `${l.terminals} 个终端` : '',
            l.startedAt ? `已持续 ${fmtDuration(Math.max(0, Date.now() - timeMs(l.startedAt)))}` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      {l.actions.map((a) => (
        <ActionRow key={a.key} a={a} onOpen={onOpen} />
      ))}
    </section>
  )
}

const STEPS = { sign: 'bg-warn-dot', conn: 'bg-na-dot', run: 'bg-run-dot' }

/** 这一次新建了连接时，时间花在哪一步。 */
function Timings({ t }) {
  const steps = [
    { key: 'sign', label: '签发证书', ms: (t.keygenMs || 0) + (t.certifyMs || 0) },
    { key: 'conn', label: '建立连接', ms: t.masterMs || 0 },
    { key: 'run', label: '执行', ms: t.sshMs || 0 },
  ].filter(({ ms }) => ms > 0)
  const sum = steps.reduce((n, { ms }) => n + ms, 0) || 1
  return (
    <Cell className="flex flex-col gap-3">
      <div className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {steps.map(({ key, ms }) => (
          <span key={key} className={cn('min-w-1', STEPS[key])} style={{ flexGrow: ms / sum }} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground tabular-nums">
        {steps.map(({ key, label, ms }) => (
          <span key={key} className="inline-flex items-center gap-1.5">
            <i className={cn('size-2 rounded-full', STEPS[key])} />
            {label} {fmtLatency(ms)}
          </span>
        ))}
      </div>
    </Cell>
  )
}

const place = (label, node, path) => (
  <BlockRow
    label={
      <span className="inline-flex items-center gap-2">
        {label}
        <NodeRef node={node} />
      </span>
    }
  >
    {path ? <CopyValue text={path} /> : null}
  </BlockRow>
)

function Detail({ a }) {
  const { transfer: t, timings } = a
  const why = a.errorCode ? `${a.reasonText || '命令报错'}（错误码 ${a.errorCode}）` : a.reasonText
  const reasons = [...new Set([why, a.error].filter(Boolean))]
  const [from, to] = t ? (t.dir === 'pull' ? [a.node, a.fromNode] : [a.fromNode, a.node]) : []
  const [source, target] = t ? (t.dir === 'pull' ? [t.remotePath, t.localPath] : [t.localPath, t.remotePath]) : []
  return (
    <>
      <Section>
        <PropRow label="时间" value={fmtSpan(a.startedAt, a.endedAt)} />
        <PropRow label="用时" value={a.durationMs == null ? null : fmtLatency(a.durationMs)} />
        <PropRow label="文件大小" value={t?.bytes == null ? null : fmtBytes(t.bytes)} />
        <PropRow label="系统账号" value={a.unixUser} />
        <PropRow label="来源地址" value={a.status === 'denied' ? a.remoteAddress : null} />
      </Section>
      {reasons.length > 0 ? (
        <Section title={a.status === 'denied' ? '拦截原因' : '失败原因'} tone="bad">
          {reasons.map((text) => (
            <Cell key={text} className="break-words whitespace-pre-wrap text-bad">
              {text}
            </Cell>
          ))}
        </Section>
      ) : null}
      {a.command ? (
        <Section title="命令">
          <CodeBlock text={a.command} />
        </Section>
      ) : null}
      {t ? (
        <Section title="文件">
          {place('从', from, source)}
          {place('到', to, target)}
        </Section>
      ) : null}
      {timings && !timings.reused ? (
        <Section title="耗时分解">
          <Timings t={timings} />
        </Section>
      ) : null}
    </>
  )
}

export default function Exec({ mesh }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  // 两端各记一份审计：始终读全部节点再合并，顶栏节点只作筛选（在该节点上执行的）
  const { meshes, settled, current, error } = useMeshes('shell', { limit: 300 }, 'all', tick, { progressive: false })
  // 刚打开时显示的是上次存下的，那时在跑的现在不一定还在跑，取到新的再列“正在进行”
  const [fresh, setFresh] = useState(current)
  if (current && !fresh) setFresh(true)
  const [params, updateQuery] = useHashQuery()
  const resetPage = () => updateQuery(writePager(params, { size: readPager(params).size }))
  const [onlyFailed, setOnlyFailed] = useState(false)
  const [open, setOpen] = useState(null)

  const keys = useMemo(() => scopeKeys(meshes, mesh), [meshes, mesh])
  const history = useMemo(() => buildHistory(meshes).filter((s) => sessionInScope(keys, s)), [meshes, keys])
  const live = useMemo(
    () => (onlyFailed || !fresh ? [] : buildLive(meshes, history).filter((s) => sessionInScope(keys, s))),
    [meshes, keys, history, onlyFailed, fresh],
  )
  const list = useMemo(() => foldRepeats(onlyFailed ? failedOnly(history) : settledOnly(history)), [history, onlyFailed])
  const { topRef, shown, pager } = useRecordPages(list, [params, updateQuery])
  const truncated = meshes.filter((m) => m.ok && m.result?.auditTruncated)
  // 抽屉按 key 回查当前数据：自动刷新不丢选中
  const sel = useMemo(() => history.flatMap((s) => s.actions).find((a) => a.key === open), [history, open])

  return (
    <>
      {!settled ? (
        <PageLoading />
      ) : error && meshes.length === 0 ? (
        <div className="notice error">{error}</div>
      ) : (
        <div>
          <MeshError meshes={meshes} />
          {truncated.map((m) => (
            <div key={meshValue(m)} className="notice budget">
              <NodeRef size="md" node={m} /> {budgetNotice(m.result.auditTruncated.returned)}
            </div>
          ))}
          <div className="toolbar">
            <Tabs
              value={onlyFailed ? 'failed' : 'all'}
              onValueChange={(v) => {
                setOnlyFailed(v === 'failed')
                resetPage()
              }}
            >
              <TabsList aria-label="远程执行分类筛选" className="group-data-[orientation=horizontal]/tabs:h-8">
                <TabsTrigger value="all" className="flex-none px-3 text-ui">
                  全部
                </TabsTrigger>
                <TabsTrigger value="failed" className="flex-none px-3 text-ui">
                  失败
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <div className="flex flex-col gap-4">
            {live.length ? (
              <Section title="正在进行" bare className="px-0 pt-0">
                {live.map((l) => (
                  <LiveCard key={l.key} l={l} onOpen={setOpen} />
                ))}
              </Section>
            ) : null}
            <div ref={topRef}>
              {list.length === 0 ? (
                <EmptyCard>{history.length ? '没有符合条件的记录' : '暂无远程执行记录'}</EmptyCard>
              ) : (
                <>
                  <Section title={live.length ? '最近' : undefined} bare className="px-0 pt-0">
                    {shown.map((s) => (
                      <SessionCard key={s.key} s={s} onOpen={setOpen} />
                    ))}
                  </Section>
                  <Pager {...pager} />
                </>
              )}
            </div>
          </div>
        </div>
      )}
      <Drawer
        open={!!sel}
        onClose={() => setOpen(null)}
        label={sel?.title}
        head={
          sel ? (
            <DrawerTitle title={sel.title} at={sel.startedAt} mono={Boolean(sel.command)}>
              <Status domain="call" value={sel.status} title="" />
              <Route s={sel} />
            </DrawerTitle>
          ) : null
        }
      >
        {sel ? <Detail a={sel} /> : null}
      </Drawer>
    </>
  )
}
