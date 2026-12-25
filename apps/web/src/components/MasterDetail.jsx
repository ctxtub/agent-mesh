// 左侧列表、右侧详情的页面骨架，任务、技能和 MCP 共用：收起与展开、手机上一次只显示一栏、返回列表。
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import MobileBack from './MobileBack.jsx'
import Pending from './Pending.jsx'
import { SURFACE } from './surface.js'

/**
 * name    列表里是什么（任务、技能、MCP），用在按钮名称里
 * layout  useMobileMasterDetail 的返回值
 * toolbar 列表顶部左侧内容；notice 是它下面的附加行
 * title   手机详情页返回按钮旁的标题
 */
export default function MasterDetail({ name, layout: { mobile, pane, backToList }, toolbar, notice, list, title, children }) {
  const [collapsed, setCollapsed] = useState(false)
  return (
    <div data-pane={pane} className="mobile-master-detail flex min-h-0 flex-1 gap-4 max-[860px]:flex-col">
      {collapsed && !mobile ? (
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="nav-control flex-none self-start border-line bg-card text-muted-foreground shadow-card hover:text-foreground"
          onClick={() => setCollapsed(false)}
          aria-label={`展开${name}列表`}
          title={`展开${name}列表`}
        >
          <PanelLeftOpen className="size-icon-lg" aria-hidden="true" />
        </Button>
      ) : (
        <aside className={cn(SURFACE, 'flex min-h-0 w-(--list-w) flex-none flex-col overflow-hidden max-[860px]:w-full max-[860px]:flex-[0_1_40%]')}>
          <div className="flex flex-none flex-col gap-2 border-b border-row-line px-3 py-2">
            <div className="flex min-h-9 items-center justify-between gap-2">
              {toolbar}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="master-collapse nav-control flex-none text-muted-foreground hover:text-foreground"
                onClick={() => setCollapsed(true)}
                aria-label={`收起${name}列表`}
                title={`收起${name}列表`}
              >
                <PanelLeftClose className="size-icon-lg" aria-hidden="true" />
              </Button>
            </div>
            {notice}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">{list}</div>
        </aside>
      )}
      {pane === 'detail' && (
        <div className="flex items-center gap-2 pb-2">
          <MobileBack onClick={backToList} title={title} />
        </div>
      )}
      <section
        className={cn(SURFACE, 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-md:-mx-4 max-md:rounded-none max-md:border-0 max-md:shadow-none')}
      >
        {children}
      </section>
    </div>
  )
}

/** 列表顶部只有数量时的写法；数量还没取到时传 pending 占位。 */
export const MasterCount = ({ pending, children }) =>
  pending ? <Pending className="mx-1 h-3 w-14" /> : <span className="px-1 text-ui-caption text-muted-foreground tabular-nums">{children}</span>

/** 列表里的一条，整行可点，选中时整块换底色。 */
export function MasterItem({ active, onSelect, className, children, ...rest }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: 行内有节点、Agent 等可点引用，不能用 a 或 button 包住
    <div
      role="link"
      tabIndex={0}
      aria-current={active ? 'true' : undefined}
      className={cn(
        'master-item flex cursor-pointer rounded-lg px-3 py-2 transition-colors duration-150 outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
        active && 'bg-brand-soft hover:bg-brand-soft',
        className,
      )}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        onSelect()
      }}
      {...rest}
    >
      {children}
    </div>
  )
}

/** 一条的标题：选中时用操作色。 */
export const MasterTitle = ({ active, className, children }) => (
  <span className={cn('min-w-0 truncate text-ui-body font-medium text-foreground', active && 'text-accent-ink', className)} title={children}>
    {children}
  </span>
)
