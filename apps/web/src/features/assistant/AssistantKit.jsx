// 助理面板的外壳：列表页和详情页怎么叠放，标题和返回怎么交给顶栏，报错和加载占位怎么显示。
// 面板里的卡片、条目、属性行和时间线用 components/DetailKit.jsx。
import { ChevronDown } from 'lucide-react'
import { createContext, useContext, useEffect, useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { HeadRow, ROW, Section } from '../../components/DetailKit.jsx'
import Empty from '../../components/Empty.jsx'
import RowButton from '../../components/RowButton.jsx'
import { useDelayed } from '../../hooks/useTimers.js'

// 面板外壳提供 setTitle（详情页把标题交给顶栏）、back（返回上一级，编辑页没保存会先问）、leave（保存之后直接返回）和 guard（编辑页登记的询问）。
export const PanelContext = createContext({ setTitle: () => {}, back: () => {}, leave: () => {}, guard: { current: null } })

// 列表在详情下面保持挂载，返回时筛选、页码和滚动位置都在。
export function PanelLayers({ detail, children }) {
  return (
    <>
      <div data-panel-scroll="true" inert={Boolean(detail)} className="absolute inset-0 overflow-y-auto overscroll-contain pb-6">
        {children}
      </div>
      {detail ? <div className="absolute inset-0 flex flex-col bg-canvas">{detail}</div> : null}
    </>
  )
}

export function DetailPage({ title, footer, children }) {
  const { setTitle } = useContext(PanelContext)
  useEffect(() => {
    setTitle(title ?? '')
    return () => setTitle('')
  }, [setTitle, title])
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-6">{children}</div>
      {footer ? <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-panel px-4 py-2">{footer}</div> : null}
    </>
  )
}

/** 面板里没有内容。 */
export function PanelEmpty({ children }) {
  return (
    <Section>
      <Empty>{children}</Empty>
    </Section>
  )
}

export function PanelError({ children }) {
  return children ? (
    <div role="alert" className="notice error mx-4 mt-3 mb-0">
      {children}
    </div>
  ) : null
}

// 工具：中文名和标识在上，说明默认两行，点开看全文和可用场合。
export function ToolRow({ label, name, description, usage }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <RowButton aria-expanded={open} onClick={() => setOpen((v) => !v)} className={cn(ROW, 'items-start py-2')}>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-baseline gap-x-2">
            {label === name ? null : <span className="text-ui-body leading-5 font-medium">{label}</span>}
            <code className="bg-transparent p-0 font-mono text-ui-caption leading-5 break-all text-muted-foreground">{name}</code>
          </span>
          {description ? (
            <span className={cn('text-ui leading-5 break-words text-muted-foreground', open ? 'whitespace-pre-wrap' : 'line-clamp-2')}>{description}</span>
          ) : null}
          {open && usage ? <span className="pt-1 text-ui-caption leading-5 text-muted-foreground">可用于：{usage}</span> : null}
        </span>
        <ChevronDown aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180')} />
      </RowButton>
    </div>
  )
}

// 加载占位，行高、间距与条目、属性行、正文一致，内容到达时不跳动；200ms 后才出现。
// shape：list 条目列表，props 属性行，text 正文，detail 摘要加正文，chat 对话。
const WIDTHS = [44, 62, 36, 54, 48]

function SkeletonRows({ count, list }) {
  return (
    <Section title={<Skeleton className="my-1 h-3 w-14 rounded" />}>
      {WIDTHS.slice(0, count).map((w) =>
        list ? (
          <div key={w} className={cn(ROW, 'min-h-14 py-2')}>
            <Skeleton className="size-2 shrink-0 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-3 rounded" style={{ width: `${w}%` }} />
              <Skeleton className="h-2.5 rounded" style={{ width: `${w + 20}%` }} />
            </div>
            <Skeleton className="h-2.5 w-10 shrink-0 rounded" />
          </div>
        ) : (
          <div key={w} className={cn(ROW, 'min-h-11 justify-between py-2')}>
            <Skeleton className="h-3 rounded" style={{ width: `${w / 2}%` }} />
            <Skeleton className="h-3 w-14 rounded" />
          </div>
        ),
      )}
    </Section>
  )
}

export function PanelLoading({ shape = 'list' }) {
  const visible = useDelayed()
  return (
    <div role="status" aria-label="加载中" aria-busy="true">
      {visible ? (
        <div aria-hidden="true">
          {shape === 'list' ? <SkeletonRows count={5} list /> : null}
          {shape === 'props' ? <SkeletonRows count={4} /> : null}
          {shape === 'detail' ? (
            <Section>
              <HeadRow meta={<Skeleton className="h-3 w-24 rounded" />}>
                <Skeleton className="h-5 w-16 rounded-full" />
              </HeadRow>
            </Section>
          ) : null}
          {shape === 'chat' ? (
            <div className="flex flex-col gap-6 px-3 py-4">
              {[38, 26].map((w) => (
                <div key={w} className="flex flex-col gap-3">
                  <Skeleton className="mb-3 h-10 self-end rounded-2xl" style={{ width: `${w}%` }} />
                  <Skeleton className="h-3 rounded" style={{ width: `${w + 50}%` }} />
                  <Skeleton className="h-3 rounded" style={{ width: `${w + 34}%` }} />
                </div>
              ))}
            </div>
          ) : null}
          {shape === 'text' || shape === 'detail' ? (
            <Section>
              <div className="flex flex-col gap-3 px-4 py-4">
                {[92, 84, 96, 60].map((w) => (
                  <Skeleton key={w} className="h-3 rounded" style={{ width: `${w}%` }} />
                ))}
              </div>
            </Section>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** 打开的这一条不在取到的内容里：这次还没问过先占位，没取到写原因，问过了确实没有才写 children 那句话。 */
export function MissingPage({ title, shape = 'detail', current, error, children }) {
  return (
    <DetailPage title={title}>
      {error ? <PanelError>{error}</PanelError> : current ? <PanelEmpty>{children}</PanelEmpty> : <PanelLoading shape={shape} />}
    </DetailPage>
  )
}
