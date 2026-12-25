// 详情内容的共用件：抽屉、任务详情侧栏、助理面板、技能和 MCP 的详情、调度策略都用它们拼。
// 一块内容是一张卡片，小标题在卡片外面；卡片里一行一个属性，名称在左、取值在右，长内容名称在上、内容在下。
// 每一行没有值就不显示，页面不用自己判断。
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { fmtRelative, fmtStamp } from '../lib/format.js'
import { plainText } from '../lib/plain-text.js'
import CopyBtn from './CopyBtn.jsx'
import Empty from './Empty.jsx'
import FoldText from './FoldText.jsx'
import MarkdownView from './MarkdownView.jsx'
import RowButton from './RowButton.jsx'
import { SURFACE } from './surface.js'

const DOTS = { ok: 'bg-ok-dot', run: 'bg-run-dot', warn: 'bg-warn-dot', bad: 'bg-bad-dot', na: 'bg-na-dot' }
/** 一行的布局，自己拼行时用它，内边距和触屏高度才一致。 */
export const ROW = 'detail-row flex w-full min-w-0 items-center gap-3 px-4 text-left text-foreground'
const ROW_HOVER = 'no-underline hover:bg-fill hover:no-underline'
const blank = (value) => value === null || value === undefined || value === false || value === ''

function Dot({ tone, label }) {
  return (
    <span className="flex h-5 shrink-0 items-center">
      <i aria-hidden="true" className={cn('size-2 rounded-full', DOTS[tone] ?? DOTS.na)} />
      {label ? <span className="sr-only">{label}</span> : null}
    </span>
  )
}

/** 抽屉头部：标题写这件事本身，下一行放状态、谁派给谁和发生的时间 at。标题是一条命令时加 mono。 */
export function DrawerTitle({ title, at, mono = false, children }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 pb-4">
      <h3 className={cn('truncate', mono && 'font-mono text-ui-body leading-6')} title={title}>
        {title}
      </h3>
      <div className="flex flex-wrap items-center gap-2 text-ui-caption text-muted-foreground">
        {children}
        {at ? <Chip title={fmtStamp(at)}>{fmtRelative(at)}</Chip> : null}
      </div>
    </div>
  )
}

/** 头部里的小标签，与状态胶囊等高。 */
export function Chip({ title, className, children }) {
  return (
    <span
      className={cn(
        'ref-badge inline-flex items-center rounded-full bg-muted px-2 text-muted-foreground tabular-nums ring-1 ring-hairline ring-inset',
        className,
      )}
      title={title}
    >
      {children}
    </span>
  )
}

/** 一张卡片，里面的行用细线隔开。tone="bad" 用于失败原因。 */
export function Rows({ tone, className, children }) {
  return (
    <div className={cn(SURFACE, 'min-w-0 divide-y divide-row-line overflow-hidden', tone === 'bad' && 'border-bad-ring bg-bad-bg', className)}>{children}</div>
  )
}

/** 本来该有卡片的地方没有内容：空状态也放在一张卡片里。 */
export function EmptyCard({ children }) {
  return (
    <Rows>
      <Empty>{children}</Empty>
    </Rows>
  )
}

/**
 * 一块内容：标题在外，内容在卡片里。
 * href：这里只列了一部分时，标题右侧给出「全部」入口。bare：内容自带外框，不再套卡片。
 * action：标题右侧的其他内容。className 只用来改外边距，例如两块并排。
 */
export function Section({ title, count, href, action, tone, bare = false, className, children }) {
  return (
    <section className={cn('flex min-w-0 flex-col px-4 pt-4', className)}>
      {title ? (
        <h3 className="m-0 flex items-center gap-1.5 px-1 pb-2 text-ui leading-5 font-semibold text-foreground">
          {title}
          {count > 0 ? <span className="font-normal text-muted-foreground tabular-nums">{count}</span> : null}
          {action ? <span className="ml-auto text-ui-caption font-normal text-muted-foreground tabular-nums">{action}</span> : null}
          {href ? (
            <a href={href} className={cn('card-link -my-1 text-ui-caption font-medium', !action && 'ml-auto')}>
              全部
              <ChevronRight className="size-icon-sm" aria-hidden="true" />
            </a>
          ) : null}
        </h3>
      ) : null}
      {bare ? (
        <div className="flex flex-col gap-3">{children}</div>
      ) : (
        <Rows tone={tone} className="flex-1">
          {children}
        </Rows>
      )}
    </section>
  )
}

/** 列表条目：状态点、标题、一行摘要、时间、箭头，点了进入下一页。tag 是标题旁带状态色的标签，形状同状态：{label, tone}。 */
export function ItemRow({ href, tone, status, title, tag, summary, meta, alert = false, strong = false }) {
  return (
    <a href={href} className={cn(ROW, ROW_HOVER, 'min-h-14 py-2')}>
      <Dot tone={tone} label={status} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn('truncate text-ui-body leading-5', strong ? 'font-semibold' : 'font-medium')}>{title}</span>
          {tag ? (
            <Badge variant={tag.tone} size="sm">
              {tag.label}
            </Badge>
          ) : null}
        </span>
        {summary ? <span className="truncate text-ui leading-5 text-muted-foreground">{summary}</span> : null}
      </span>
      {meta ? <span className={cn('shrink-0 text-ui-caption tabular-nums', alert ? 'text-bad' : 'text-muted-foreground')}>{meta}</span> : null}
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-subtle" />
    </a>
  )
}

/** 属性行：左边名称，右边取值或控件；带 href 时进入下一页。 */
export function PropRow({ label, htmlFor, value, tone, href, onClick, children }) {
  if (blank(value) && !children && !href) return null
  const body = (
    <>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="shrink-0 text-ui-body">
          {label}
        </label>
      ) : (
        <span className="shrink-0 text-ui-body">{label}</span>
      )}
      <span className={cn('min-w-0 flex-1 text-right text-ui break-words tabular-nums', tone === 'bad' ? 'text-bad' : 'text-muted-foreground')}>{value}</span>
      {children}
      {href ? <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-subtle" /> : null}
    </>
  )
  return href ? (
    <a href={href} onClick={onClick} className={cn(ROW, ROW_HOVER, 'min-h-11 py-2')}>
      {body}
    </a>
  ) : (
    <div className={cn(ROW, 'min-h-11 py-2')}>{body}</div>
  )
}

/** 长内容的一行：名称在上，内容占满整行，用于路径、一组标签和多行说明。 */
export function BlockRow({ label, children }) {
  if (blank(children)) return null
  return (
    <div className="flex min-w-0 flex-col gap-1.5 px-4 py-3">
      <span className="text-ui-body">{label}</span>
      <div className="min-w-0 text-ui text-muted-foreground [overflow-wrap:anywhere]">{children}</div>
    </div>
  )
}

/** 路径、地址、编号这类要照抄的内容：等宽显示，右边是复制，和第一行字对齐。children：显示的和复制的不一样时用。 */
export function CopyValue({ text, children }) {
  return (
    <span className="flex min-w-0 items-start gap-1">
      <code className="min-w-0 flex-1 font-mono text-ui-caption leading-5 break-all" title={children ? text : undefined}>
        {children ?? text}
      </code>
      <CopyBtn text={text} />
    </span>
  )
}

/** 整块的等宽内容，例如一条命令；右上角是复制，太长时先折叠。 */
export function CodeBlock({ text, lines = 16 }) {
  return (
    <div className="relative px-4 py-3">
      <FoldText text={text} lines={lines} className="pr-6 font-mono text-ui-caption leading-5 break-words whitespace-pre-wrap text-foreground" />
      <span className="absolute top-3 right-4 flex">
        <CopyBtn text={text} />
      </span>
    </div>
  )
}

/** 卡片里的自由内容，只补上和属性行一样的内边距。 */
export const Cell = ({ className, children }) => <div className={cn('min-w-0 px-4 py-3 text-ui', className)}>{children}</div>

/** 详情开头的摘要行：左边是状态胶囊或来源，右边是时间。 */
export function HeadRow({ meta, alert = false, children }) {
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 text-ui-body font-medium">
      {children}
      {meta ? <span className={cn('ml-auto text-ui font-normal tabular-nums', alert ? 'text-bad' : 'text-muted-foreground')}>{meta}</span> : null}
    </div>
  )
}

/** 正文，按 Markdown 显示。lines：超过这么多行时先折叠。 */
export function TextBlock({ text, lines = Number.POSITIVE_INFINITY }) {
  return (
    <div className="px-4 py-3">
      <FoldText text={text} lines={lines} markdown />
    </div>
  )
}

const isLong = (body) => Boolean(body) && (body.length > 60 || body.includes('\n'))

// 时间线上的一条：标题和时间一行，补充一行，正文先露两行，点开看全文。
// foldable：这条时间线里有能点开的，没有正文的也留出图标的位置，时间才对得齐。
function Step({ tone, text, sub, time, body, foldable, last }) {
  const [open, setOpen] = useState(false)
  const long = isLong(body)
  const line = (
    <>
      <Dot tone={tone} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-start gap-2">
          <span className="min-w-0 flex-1 text-ui leading-5 break-words">{text}</span>
          {time ? <time className="shrink-0 text-ui-caption leading-5 text-muted-foreground tabular-nums">{time}</time> : null}
          {foldable ? (
            <ChevronDown
              aria-hidden="true"
              className={cn('mt-0.5 size-4 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180', !long && 'invisible')}
            />
          ) : null}
        </span>
        {sub ? <span className="text-ui-caption leading-5 break-words text-muted-foreground">{sub}</span> : null}
        {body && !open ? <span className={cn('text-ui leading-5 break-words text-muted-foreground', long && 'line-clamp-2')}>{plainText(body)}</span> : null}
      </span>
    </>
  )
  return (
    <li className="relative">
      {long ? (
        <RowButton aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(ROW, 'items-start py-2')}>
          {line}
        </RowButton>
      ) : (
        <div className={cn(ROW, 'items-start py-2')}>{line}</div>
      )}
      {open ? (
        <div className="pr-4 pb-3 pl-9">
          <MarkdownView text={body} />
        </div>
      ) : null}
      {last ? null : <span aria-hidden="true" className="pointer-events-none absolute top-7 -bottom-2 left-5 w-px -translate-x-1/2 bg-line-strong" />}
    </li>
  )
}

const TIMELINE_FOLD = 20

/** 时间线：最新的在最上面，圆点用细线连起来。 */
export function Timeline({ items }) {
  const [all, setAll] = useState(false)
  const shown = all ? items : items.slice(0, TIMELINE_FOLD)
  const foldable = items.some((item) => isLong(item.body))
  return (
    <>
      <ol className="m-0 list-none p-0 py-1">
        {shown.map(({ key, ...item }, index) => (
          <Step key={key} {...item} foldable={foldable} last={index === shown.length - 1} />
        ))}
      </ol>
      {items.length > TIMELINE_FOLD ? (
        <div className="px-2 py-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => setAll((v) => !v)} className="text-muted-foreground">
            {all ? '收起' : `展开全部 ${items.length} 条`}
          </Button>
        </div>
      ) : null}
    </>
  )
}
