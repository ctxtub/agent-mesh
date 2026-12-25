import { ArrowRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import AgentRef from '../../components/AgentRef.jsx'
import Avatar from '../../components/Avatar.jsx'
import Code from '../../components/Code.jsx'
import DataTable from '../../components/DataTable.jsx'
import { Cell, Chip, DrawerTitle, EmptyCard, PropRow, Section, TextBlock } from '../../components/DetailKit.jsx'
import Drawer from '../../components/Drawer.jsx'
import MeshError from '../../components/MeshError.jsx'
import MobileBack from '../../components/MobileBack.jsx'
import ModelName from '../../components/ModelName.jsx'
import NodeRef from '../../components/NodeRef.jsx'
import PageLoading from '../../components/PageLoading.jsx'
import Pager from '../../components/Pager.jsx'
import RowButton from '../../components/RowButton.jsx'
import Status from '../../components/Status.jsx'
import { useHashQuery } from '../../hooks/useHashQuery.js'
import { useAutoRefresh, useMeshes } from '../../hooks/useMeshes.js'
import { useMorePages, useRecordPages } from '../../hooks/useRecordPages.js'
import { api, meshValue } from '../../lib/api.js'
import { fmtCount, fmtRelative, fmtSeconds, fmtSpan, fmtTime } from '../../lib/format.js'
import { setHeaderAction } from '../../lib/header-action-bus.js'
import { OPERATOR } from '../../lib/roles.js'
import {
  candidateGroups,
  confidenceOf,
  DIFFICULTY_LABELS,
  difficultyBars,
  dispatchEvidence,
  dispatchFailureReason,
  dispatchRows,
  dispatchSummary,
  failedStepLabel,
  meshPages,
  modelRows,
  nextOffsetOf,
  pct,
  policyLayers,
  policyVersionLine,
  policyView,
  resultOf,
  selectedOf,
  sharedPolicy,
  taskHref,
  usageSummary,
} from '../../model/dispatch-model.js'

const FIRST_LIMIT = 200
const MORE_LIMIT = 200
const firstLine = (s) =>
  dispatchSummary(s)
    .split('\n')
    .find((l) => l.trim())
    ?.trim() ?? ''

// 策略二级页的标题行：左上箭头返回记录
function PolicyHeader({ onBack, version }) {
  return (
    <div data-policy-header className="flex items-center gap-2">
      <MobileBack title="调度策略" onClick={onBack} />
      {version ? (
        <span
          title={version.title || undefined}
          className={cn('flex-none text-ui-caption tabular-nums', version.stale ? 'font-semibold text-warn' : 'text-muted-foreground')}
        >
          {version.text}
        </span>
      ) : null}
    </div>
  )
}
export default function Dispatch({ mesh }) {
  const [params, updateQuery] = useHashQuery()
  const tab = params.get('tab') === 'policy' ? 'policy' : 'records'
  const onTab = (t) => {
    const next = new URLSearchParams()
    if (t !== 'records') next.set('tab', t)
    updateQuery(next)
  }
  return tab === 'policy' ? <Policy onBack={() => onTab('records')} /> : <Records mesh={mesh} params={params} updateQuery={updateQuery} />
}

// ── 记录 ──

// 发起方：Agent 或管理员
function Origin({ r }) {
  const { node, agent } = r.origin ?? {}
  return (
    <span className="inline-flex min-w-0 max-w-full">
      <AgentRef node={node || r.nodeId || r._mesh} agent={agent || OPERATOR} />
    </span>
  )
}

// 难度：三段等长小胶囊 + 档名（次要信息样式）；已到达的段着色（困难用 warn 色），未到达的用中性底
function Difficulty({ level }) {
  if (level == null || !DIFFICULTY_LABELS[level]) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-ui-caption text-muted-foreground">
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <span key={i} className={cn('h-1.5 w-3 rounded-full', i <= level ? (level === 2 ? 'bg-warn-dot' : 'bg-brand') : 'bg-fill-strong')} />
        ))}
      </span>
      {DIFFICULTY_LABELS[level]}
    </span>
  )
}

// 概率条：选中的主色，其余中性灰
function Bar({ p, chosen }) {
  const w = typeof p === 'number' ? Math.max(p > 0 ? 2 : 0, Math.min(100, p * 100)) : 0
  return (
    <span className="relative block h-1.5 overflow-hidden rounded-full bg-fill-strong">
      <span className={cn('absolute inset-y-0 left-0 rounded-full transition-[width]', chosen ? 'bg-brand' : 'bg-subtle/60')} style={{ width: `${w}%` }} />
    </span>
  )
}

function Records({ mesh, params, updateQuery }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  const { meshes, settled, error } = useMeshes('dispatch', { limit: FIRST_LIMIT }, mesh, tick, { progressive: false })
  // 「策略」放在顶栏标题行右侧，不单独占一行；离开本页时撤下
  useEffect(() => {
    setHeaderAction({ label: '策略', href: '#/dispatch?tab=policy' })
    return () => setHeaderAction(null)
  }, [])
  return (
    <>
      {!settled ? (
        <PageLoading />
      ) : error && meshes.length === 0 ? (
        <div className="notice error">{error}</div>
      ) : (
        <>
          <MeshError meshes={meshes} />
          <RecordsTable key={mesh} mesh={mesh} meshes={meshes} params={params} updateQuery={updateQuery} />
        </>
      )}
    </>
  )
}

function RecordCards({ rows, onOpen, emptyText }) {
  if (!rows.length) return <EmptyCard>{emptyText}</EmptyCard>
  return (
    <ul className="record-cards">
      {rows.map((r) => {
        const selected = selectedOf(r)
        const confidence = confidenceOf(r)
        const result = resultOf(r)
        const failure = dispatchFailureReason(r)
        const hasDifficulty = r.difficulty?.level != null && Boolean(DIFFICULTY_LABELS[r.difficulty.level])
        const hasMeta = Boolean(failure || hasDifficulty || confidence || selected?.model)
        return (
          <li key={r._key}>
            <RowButton className="record-card" onClick={() => onOpen(r)}>
              <span className="record-card-row">
                {r.dryRun && result !== 'dryrun' ? <Chip className="shrink-0">预演</Chip> : null}
                <span className="min-w-0 flex-1 truncate text-ui-body leading-5 font-medium text-foreground" title={dispatchSummary(r.task)}>
                  {firstLine(r.task) || '—'}
                </span>
                <time className="record-card-time text-ui-caption text-subtle tabular-nums" title={fmtTime(r.at)}>
                  {fmtRelative(r.at)}
                </time>
              </span>
              <span className="record-card-row">
                <Origin r={r} />
                <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-subtle" />
                {selected ? <AgentRef node={selected.node} agent={selected.agent} /> : <span className="text-ui-caption text-muted-foreground">—</span>}
                <span className="record-card-result">
                  <Status domain="dispatch" value={result} />
                </span>
              </span>
              {hasMeta ? (
                <span className="record-card-row text-ui-caption text-muted-foreground">
                  {failure ? (
                    <span className="record-card-line text-ui-caption text-muted-foreground">{failure}</span>
                  ) : (
                    <>
                      {hasDifficulty ? <Difficulty level={r.difficulty.level} /> : null}
                      {confidence ? <span className={cn('shrink-0 tabular-nums', hasDifficulty && 'meta-dot')}>把握 {pct(confidence.value)}</span> : null}
                      {selected?.model ? (
                        <ModelName model={selected.model} effort={selected.effort} className={(hasDifficulty || confidence) && 'meta-dot'} />
                      ) : null}
                    </>
                  )}
                </span>
              ) : null}
            </RowButton>
          </li>
        )
      })}
    </ul>
  )
}

function RecordsTable({ mesh, meshes, params, updateQuery }) {
  const okMeshes = meshes.filter((m) => m.ok)
  const { extra, failed, loadMore } = useMorePages('dispatch')
  const [probe, setProbe] = useState(null) // 深链 id 不在已加载范围时单独查到的记录

  const nodes = okMeshes.map((m) => {
    const v = meshValue(m)
    const pages = [m.result, ...(extra[v] ?? [])]
    return { v, pages, next: nextOffsetOf(pages[pages.length - 1]) }
  })
  const rows = dispatchRows(nodes.flatMap((n) => n.pages.map((p) => ({ mesh: n.v, items: p?.items }))))
  const more = nodes.filter((n) => n.next != null)
  const { topRef, shown, pager } = useRecordPages(rows, [params, updateQuery], () =>
    loadMore(more.map((n) => ({ node: n.v, params: { limit: MORE_LIMIT, offset: n.next } }))),
  )
  const emptyText = '暂无自动分派记录'

  const openId = params.get('id')
  const loaded = rows.find((r) => r.id === openId)
  const detail = openId ? (loaded ?? (probe?.id === openId ? probe : null)) : null
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在深链 id 变化且未加载到时补查
  useEffect(() => {
    if (!openId || loaded) return
    let alive = true
    api('dispatch', { q: openId, limit: 5 }, mesh)
      .then((ms) => {
        if (!alive) return
        const hit = dispatchRows(meshPages(ms)).find((r) => r.id === openId)
        if (hit) setProbe(hit)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [openId, Boolean(loaded)])

  const open = (r) => {
    if (String(window.getSelection())) return
    const next = new URLSearchParams(params)
    next.set('id', r.id)
    updateQuery(next)
  }
  const close = () => {
    const next = new URLSearchParams(params)
    next.delete('id')
    updateQuery(next)
  }

  return (
    <>
      <div ref={topRef} />
      <RecordCards rows={shown} onOpen={open} emptyText={emptyText} />
      <Pager {...pager} more={more.length > 0} />
      {failed ? <div className="notice error">后面的记录没有取到，请稍后重试</div> : null}
      <RecordDrawer r={detail} onClose={close} />
    </>
  )
}

// ── 记录抽屉 ──

// 一行：名称 | 概率条 | 百分比；选中行浅主色底，被过滤的灰显并写原因
function ProbRow({ label, p, chosen, note, indent }) {
  return (
    <div
      className={cn(
        'grid min-h-11 grid-cols-[minmax(0,232px)_minmax(0,1fr)_44px] items-center gap-3 px-4 py-2 text-ui max-md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_40px]',
        indent && 'pl-8',
        chosen && 'bg-brand-soft',
        note && 'opacity-60',
      )}
    >
      <span className={cn('flex min-w-0 items-center', chosen && 'font-medium')}>{label}</span>
      {note ? (
        <span className="col-span-2 truncate text-ui-caption text-muted-foreground" title={note}>
          {note}
        </span>
      ) : p == null ? (
        <span className="col-span-2" />
      ) : (
        <>
          <Bar p={p} chosen={chosen} />
          <span className={cn('text-right text-ui-caption tabular-nums', chosen ? 'font-semibold text-accent-ink' : 'text-muted-foreground')}>{pct(p)}</span>
        </>
      )}
    </div>
  )
}

function Candidates({ r }) {
  const groups = candidateGroups(r)
  if (!groups.length) return null
  return (
    <Section title="设备与 Agent">
      {groups.flatMap((g) => [
        <ProbRow
          key={g.node}
          label={<NodeRef node={g.node} />}
          p={g.p}
          chosen={g.chosen}
          note={g.p == null && g.agents.every((a) => a.filtered) ? '全部候选已过滤' : null}
        />,
        ...g.agents.map((a) => <ProbRow key={a.ref} indent label={<AgentRef node={a.node} agent={a.agent} />} p={a.p} chosen={a.chosen} note={a.filtered} />),
      ])}
    </Section>
  )
}

function Models({ r }) {
  const m = modelRows(r)
  if (!m.rows.length && !m.skipped) return null
  return (
    <Section title="模型" count={m.rows.length}>
      {m.skipped ? (
        <Cell className="text-muted-foreground">{m.skipped}</Cell>
      ) : (
        m.rows.map((x) => (
          <ProbRow
            key={x.model}
            // 手机上换行，档位写在末尾，截断后几行会看起来一样
            label={<ModelName model={x.model} className="text-ui-caption max-md:whitespace-normal" />}
            p={x.p}
            chosen={x.chosen}
          />
        ))
      )}
    </Section>
  )
}

function DifficultyBars({ r }) {
  const bars = difficultyBars(r)
  if (!bars) return null
  return (
    <Section title="难度">
      {bars.map((b) => (
        <ProbRow key={b.level} label={b.label} p={b.p} chosen={b.chosen} />
      ))}
    </Section>
  )
}

function FilteredModels({ groups }) {
  if (!groups.length) return null
  return (
    <Section title="被排除的模型">
      {groups.map((group) => (
        <Cell key={group.ref} className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <AgentRef node={group.node} agent={group.agent} />
            {group.live ? <span className="text-ui-caption text-muted-foreground">实时目录</span> : null}
          </div>
          {group.reasons.map(({ note, models }) => (
            <div key={note} className="flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 text-ui-caption text-muted-foreground">{note}</span>
              {models.map((model) => (
                <ModelName key={model} model={model} tag />
              ))}
            </div>
          ))}
          {group.omitted ? <div className="text-ui-caption text-muted-foreground">另有 {group.omitted} 个模型已排除</div> : null}
        </Cell>
      ))}
    </Section>
  )
}

const usageText = ({ calls, tokens, cost }) =>
  [
    calls ? `${calls} 次调用` : null,
    tokens != null ? `${fmtCount(tokens)} tokens` : null,
    cost != null ? `$${cost < 0.01 ? cost.toPrecision(2) : cost.toFixed(4)}` : null,
  ]
    .filter(Boolean)
    .join(' · ')

function RecordDetail({ r }) {
  const selected = selectedOf(r)
  const confidence = confidenceOf(r)
  const evidence = dispatchEvidence(r)
  const usage = usageSummary(r)
  const failure = r.error || (selected ? null : dispatchFailureReason(r))
  return (
    <>
      <Section>
        <PropRow label="时间" value={fmtSpan(r.at)} />
        <PropRow label="模型" value={selected?.model ? <ModelName model={selected.model} effort={selected.effort} tag /> : null} />
        <PropRow label="难度" value={DIFFICULTY_LABELS[r.difficulty?.level] ? <Difficulty level={r.difficulty.level} /> : null} />
        <PropRow label="把握" value={confidence?.steps.map(([step, value]) => `${step} ${pct(value)}`).join(' · ')} />
        <PropRow label="查看任务" href={taskHref(r)} />
      </Section>
      {failure ? (
        <Section title="未派出原因" tone="bad">
          <Cell className="break-words whitespace-pre-wrap text-bad">{failure}</Cell>
        </Section>
      ) : null}
      {evidence.failure ? (
        <Section title="失败原因" tone="bad">
          <Cell className="text-bad">{evidence.failure}</Cell>
        </Section>
      ) : null}
      <Section title="任务">
        <TextBlock text={r.task} lines={12} />
      </Section>
      <Candidates r={r} />
      <Models r={r} />
      <DifficultyBars r={r} />
      <FilteredModels groups={evidence.filtering} />
      <Section title="决策">
        <PropRow label="停在哪一步" value={r.failedStep ? (failedStepLabel(r.failedStep) ?? r.failedStep) : null} />
        <PropRow label="指定范围" value={r.auto ? <Code>auto:{r.auto}</Code> : null} />
        <PropRow label="策略版本" value={`${evidence.policy}${evidence.reused ? ' · 复用预演' : ''}`} />
        <PropRow label="决策模型" value={usage.model ? <ModelName model={usage.model} tag /> : null} />
        <PropRow label="决策用量" value={usageText(usage)} />
      </Section>
    </>
  )
}

function RecordDrawer({ r, onClose }) {
  const title = r ? firstLine(r.task) || '自动分派' : ''
  const result = r ? resultOf(r) : null
  const selected = selectedOf(r)
  return (
    <Drawer
      open={Boolean(r)}
      onClose={onClose}
      label={title}
      head={
        r ? (
          <DrawerTitle title={title} at={r.at}>
            <Status domain="dispatch" value={result} title="" />
            {r.dryRun && result !== 'dryrun' ? <Chip>预演</Chip> : null}
            <span className="inline-flex min-w-0 items-center gap-2">
              <Origin r={r} />
              {selected ? (
                <>
                  <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-subtle" />
                  <AgentRef node={selected.node} agent={selected.agent} />
                </>
              ) : null}
            </span>
          </DrawerTitle>
        ) : null
      }
    >
      {r ? <RecordDetail r={r} /> : null}
    </Drawer>
  )
}

// ── 策略 ──

function Policy({ onBack }) {
  const [tick, setTick] = useState(0)
  useAutoRefresh(() => setTick((t) => t + 1))
  const { meshes, settled, error } = useMeshes('policy', {}, 'all', tick)
  const { primary, skewed } = sharedPolicy(meshes)
  return (
    <>
      <div className="toolbar">
        <PolicyHeader onBack={onBack} version={primary ? policyVersionLine(policyView(primary.result)) : null} />
      </div>
      {!settled && !primary ? (
        <PageLoading />
      ) : error && meshes.length === 0 ? (
        <div className="notice error">{error}</div>
      ) : (
        <>
          <MeshError meshes={meshes} />
          {skewed.map((m) => (
            <div className="notice warn flex flex-wrap items-center gap-2" key={meshValue(m)}>
              <NodeRef node={m} />
              <span>{policyVersionLine(policyView(m.result)).text}</span>
            </div>
          ))}
          {primary ? <PolicyNode m={primary} /> : <EmptyCard>暂无策略</EmptyCard>}
        </>
      )}
    </>
  )
}

const text = (s) => (s ? <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{s}</span> : <span className="text-subtle">—</span>)
// 精确键只覆盖了部分字段时，没写的格子沿用「所有设备」共用条目，不重复全文。
const inheritedText = (s, inherited) => (inherited ? <span className="text-subtle">同上（所有设备）</span> : text(s))
const layerColumns = (nameLabel, renderName, { inherit = false } = {}) => [
  { key: 'key', label: nameLabel, width: '24%', render: (e) => renderName(e.key, e) },
  { key: 'info', label: '信息', width: '38%', render: (e) => (inherit ? inheritedText(e.info, e.inheritsInfo) : text(e.info)) },
  { key: 'preference', label: '偏好', width: '38%', render: (e) => (inherit ? inheritedText(e.preference, e.inheritsPreference) : text(e.preference)) },
]
const NODE_COLUMNS = layerColumns('设备', (k) => <NodeRef node={k} />)
const AGENT_COLUMNS = layerColumns(
  'Agent',
  (k, e) => {
    const i = k.indexOf('/')
    if (e?.shared) {
      const agent = k.slice(i + 1)
      return (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Avatar agent={agent} size="sm" title="" />
          <span className="min-w-0 [overflow-wrap:anywhere]">所有设备 · {agent}</span>
        </span>
      )
    }
    return i > 0 ? <AgentRef node={k.slice(0, i)} agent={k.slice(i + 1)} /> : <b>{k}</b>
  },
  { inherit: true },
)
const MODEL_COLUMNS = layerColumns('模型前缀', (k) => <Code>{k}</Code>)

const LAYER_COLUMNS = { nodes: NODE_COLUMNS, agents: AGENT_COLUMNS, models: MODEL_COLUMNS }

// 纵向依次为决策配置、公共策略、设备策略、Agent 策略、模型说明；后三块没有内容时不出
function PolicyNode({ m }) {
  const p = policyView(m.result)
  const stack = 'px-0 pt-0'
  return (
    <div className="mb-9 flex flex-col gap-5">
      <Section title="决策配置" className={stack}>
        <PropRow
          label="自动分派"
          value={<Status domain="dispatch" value={p.configured ? 'completed' : 'canceled'} label={p.configured ? '已启用' : '未启用'} title="" />}
        />
        <PropRow label="决策模型" value={p.model ? <ModelName model={p.model} tag /> : null} />
        <PropRow
          label="密钥"
          value={<Status domain="dispatch" value={p.hasKey ? 'completed' : 'undispatched'} label={p.hasKey ? '已配置' : '未配置'} title="" />}
        />
        <PropRow label="接口" value={p.endpoint ? <Code title={p.endpoint}>{p.endpoint.replace(/^https?:\/\//, '')}</Code> : null} />
        <PropRow label="超时" value={p.timeoutMs != null ? fmtSeconds(Math.round(p.timeoutMs / 1000)) : null} />
        <PropRow label="限流冷却" value={fmtSeconds(p.cooldownSeconds)} />
        <PropRow
          label="排除"
          value={
            p.exclude.length ? (
              <span className="inline-flex flex-wrap justify-end gap-1.5">
                {p.exclude.map((x) => (
                  <Code key={x}>{x}</Code>
                ))}
              </span>
            ) : null
          }
        />
      </Section>
      {p.rules.length ? (
        <Section title="公共策略" count={p.rules.length} className={stack}>
          {p.rules.map((rule, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 规则按编号顺序展示
            <Cell key={i} className="flex gap-3 text-ui-body leading-relaxed">
              <span className="mt-0.5 grid size-5 flex-none place-items-center rounded-md bg-muted text-2xs font-semibold text-muted-foreground tabular-nums">
                {i + 1}
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere]">{rule}</span>
            </Cell>
          ))}
        </Section>
      ) : null}
      {p.preference ? (
        <Section title="全局偏好" className={stack}>
          <Cell className="text-ui-body leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{p.preference}</Cell>
        </Section>
      ) : null}
      {policyLayers(p).map(({ key, title, rows }) => (
        <Section key={key} title={title} count={rows.length} className={stack}>
          <DataTable columns={LAYER_COLUMNS[key]} rows={rows} rowKey={(e) => e.key} embedded fixed />
        </Section>
      ))}
    </div>
  )
}
