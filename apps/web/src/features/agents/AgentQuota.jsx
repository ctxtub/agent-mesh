// Agent 抽屉的额度标签。
import { cn } from '@/lib/utils'
import DataTable from '../../components/DataTable.jsx'
import { Cell, PropRow, Section } from '../../components/DetailKit.jsx'
import Status from '../../components/Status.jsx'
import { fmtCount, fmtCountdown, fmtTime } from '../../lib/format.js'
import { quotaLevel, quotaView, sortWindows, validQuotaWindows, windowName, windowText } from '../../model/overview-model.js'

const FILL_CLASS = { ok: 'normal', warn: 'warn', bad: 'urgent' }
// fmtCountdown 输出自带「后」尾（12 分后 / 1 时 20 分后），直接拼「重置」；已过期与
// 不可解析（'—'）不拼后缀，避免「后后」「已过期重置」这类误读
const resetLabel = (t) => (!t || t === '—' ? null : t === '已过期' ? t : `${t}重置`)
const CREDITS_EXPIRE_SOON_MS = 72 * 60 * 60 * 1000

// 额度进度条：轨道/填充沿用全局 .meter-wrap/.meter-fill，宽度铺满所在格
function Meter({ percent, level }) {
  return (
    <span className="meter-wrap w-full">
      <span className={`meter-fill ${FILL_CLASS[level]}`} style={{ width: `${percent}%` }} />
    </span>
  )
}
const Pct = ({ percent, level }) => <span className={`meter-pct${level !== 'ok' ? ` ${level}` : ''}`}>{percent}%</span>

// 一个额度窗口：名称、剩余量和重置时间；手机上进度条另起一行
function Window({ w, now }) {
  const percent = typeof w.remainingPercent === 'number' ? w.remainingPercent : 0
  const level = quotaLevel(w.remainingPercent)
  return (
    <div className="grid min-h-11 grid-cols-[minmax(0,130px)_minmax(0,1fr)_44px_minmax(0,120px)] items-center gap-x-3 gap-y-1 px-4 py-2 max-md:grid-cols-[minmax(0,1fr)_auto]">
      <span className="meter-label truncate text-ui font-medium" title={windowText(w)}>
        {windowName(w)}
      </span>
      <span className="flex max-md:order-2">
        <Meter percent={percent} level={level} />
      </span>
      <span className="text-right max-md:order-3">
        <Pct percent={percent} level={level} />
      </span>
      <span
        className="truncate text-right text-ui-caption text-muted-foreground tabular-nums max-md:order-1"
        title={w.resetAt != null ? `重置时间：${fmtTime(w.resetAt)}` : undefined}
      >
        {resetLabel(w.resetAt != null ? fmtCountdown(w.resetAt, now) : null) ?? '—'}
      </span>
    </div>
  )
}

const PACK_COLUMNS = [
  { key: 'name', label: '名称', width: '38%', ellip: true, render: (p) => <span title={p.name}>{p.name ?? '资源包'}</span> },
  { key: 'amount', label: '额度', width: '14%', align: 'right', render: (p) => <span className="mono">{fmtCount(p.amount)}</span> },
  { key: 'expireAt', label: '到期时间', width: '24%', render: (p) => <span className="fmt">{p.expireAt ? fmtTime(p.expireAt) : '—'}</span> },
  { key: 'left', label: '剩余时间', width: '24%', render: (p) => <PackLeft expireAt={p.expireAt} /> },
]
function PackLeft({ expireAt }) {
  const ms = Date.parse(expireAt)
  if (!Number.isFinite(ms)) return '—'
  const soon = ms - Date.now() < CREDITS_EXPIRE_SOON_MS
  return <span className={cn('text-ui-caption tabular-nums', soon ? 'font-semibold text-warn' : 'text-muted-foreground')}>{fmtCountdown(ms)}</span>
}

const STALE = <span className="text-warn">上次有效值</span>

// 额度标签：订阅制按分类分组逐窗口（单无名分类不显示分类标题）；积分制余额 + 积分包表。宿主没有额度信息时没有这个标签
export default function AgentQuota({ row, now }) {
  const q = row.quota
  const view = quotaView(row, now)
  const status = (props) => (
    <Section>
      <PropRow label="额度" value={<Status domain="quota" {...props} />} />
    </Section>
  )
  if (view.kind === 'status' || view.kind === 'expired')
    return status({ value: view.value ?? 'unknown', label: view.kind === 'expired' ? '额度窗口已过期' : undefined })
  const a = q?.allowance
  const wins = validQuotaWindows(q, now)
  if (wins.length) {
    const cats = new Map()
    for (const w of sortWindows(wins)) {
      const c = w.category || ''
      if (!cats.has(c)) cats.set(c, [])
      cats.get(c).push(w)
    }
    const showCat = cats.size > 1 || [...cats.keys()][0] !== ''
    return (
      <>
        {(q.stale || a.plan || a.planEnd) && (
          <Section>
            <PropRow label="套餐" value={a.plan} />
            <PropRow label="到期" value={a.planEnd ? fmtTime(a.planEnd) : null} />
            <PropRow label="数据" value={q.stale ? STALE : null} />
          </Section>
        )}
        {[...cats.entries()].map(([cat, ws]) => (
          <Section key={cat || '默认'} title={showCat ? cat || '默认' : null}>
            {ws.map((w) => (
              <Window key={`${w.window}|${w.category ?? ''}|${w.resetAt ?? w.resetTime ?? ''}`} w={w} now={now} />
            ))}
          </Section>
        ))}
        {a.note && (
          <Section>
            <Cell className="text-muted-foreground">{a.note}</Cell>
          </Section>
        )}
      </>
    )
  }
  if (a?.type === 'credits') {
    const packs = (Array.isArray(a.packages) ? a.packages : [])
      .slice()
      .sort((x, y) => (Date.parse(x?.expireAt) || Infinity) - (Date.parse(y?.expireAt) || Infinity))
    return (
      <>
        <Section>
          <PropRow label="积分余额" value={<b className="text-ui-heading font-semibold text-foreground">{fmtCount(a.balance)}</b>} />
          <PropRow label="套餐" value={a.plan} />
          <PropRow label="账号尾号" value={a.user} />
          <PropRow label="数据" value={q.stale ? STALE : null} />
        </Section>
        <Section title="积分包" count={packs.length}>
          <DataTable columns={PACK_COLUMNS} rows={packs} rowKey={(p, i) => `${p.name ?? 'pkg'}|${p.expireAt ?? i}`} emptyText="无积分包" embedded fixed />
        </Section>
      </>
    )
  }
  return null
}
