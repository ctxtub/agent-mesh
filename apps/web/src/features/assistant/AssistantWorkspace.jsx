// 助理页（#/assistant 与 #/assistant/<面板>[/<条目>]）：中间是主会话对话，右侧是助理面板。
// 面板顶栏：列表页左侧「当前面板名 ▾」打开单列菜单，右侧是筛选、新建和关闭；详情页左侧返回，标题是条目名。
// 面板可以关闭。宽屏时面板与对话并排，记住开关与上次看的面板；768–1199px 面板是右侧抽屉，
// <768px 面板全屏显示，关掉回到对话。装到手机主屏后，面板顶栏避开状态栏，底部避开 Home 指示条。
// 有哪些面板、各自的筛选和新建入口见 assistant-panels.js。
import { ChevronDown, Plus } from 'lucide-react'
import { Dialog, Popover } from 'radix-ui'
import { useEffect, useRef, useState } from 'react'
import { CloseIcon } from '@/components/icons/Navigation.jsx'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import LazyErrorBoundary from '../../components/LazyErrorBoundary.jsx'
import MobileBack from '../../components/MobileBack.jsx'
import RowButton from '../../components/RowButton.jsx'
import { useMediaQuery } from '../../hooks/useMobileLayout.js'
import { lazyFrom, loadAhead } from '../../lib/lazy-route.js'
import Assistant from './Assistant.jsx'
import { DetailPage, PanelContext, PanelLoading } from './AssistantKit.jsx'
import { ASSISTANT_DRAWER_QUERY, assistantHref, assistantParentHref, panelCounts, panelLoading } from './assistant-model.js'
import { PANELS, panelOf } from './assistant-panels.js'
import { normalizeInboxPanel, normalizeNotesPanel, normalizeTodosPanel } from './assistant-panels-model.js'
import { useAssistantPanel } from './useAssistantPanel.js'

const VIEWS = Object.fromEntries(PANELS.map(({ key, load, view }) => [key, lazyFrom(load, view)]))

const MENU_LINK =
  'assistant-menu-item flex items-center gap-2 rounded-md px-2 py-1.5 text-ui-body text-foreground no-underline hover:bg-accent hover:no-underline'

// 菜单项右侧的数量：有要用户处理的用带颜色的圆标，只是数量的写灰色数字
function PanelCount({ count, tone, note }) {
  return (
    <>
      {tone ? <Badge variant={tone}>{count}</Badge> : <span className="px-2 text-ui-caption font-normal text-muted-foreground tabular-nums">{count}</span>}
      {note ? <span className="sr-only">，{note}</span> : null}
    </>
  )
}

// 单列菜单。待办和便签先用上次取到的，打开菜单时再取一次最新的。
function PanelMenu({ active, assistant, inbox }) {
  const todos = useAssistantPanel('todos', { normalize: normalizeTodosPanel })
  const notes = useAssistantPanel('notes', { normalize: normalizeNotesPanel })
  const counts = panelCounts({ view: assistant.view, todos: todos.data, notes: notes.data, inbox: inbox.data })
  return (
    <nav aria-label="助理面板" className="flex flex-col gap-0.5 p-1.5">
      {PANELS.map(({ key, title, separated }) => (
        <div key={key} className={cn('flex flex-col', separated && 'mt-1 border-t border-line pt-1.5')}>
          <Popover.Close asChild>
            <a
              href={assistantHref(key)}
              aria-current={key === active ? 'page' : undefined}
              className={cn(MENU_LINK, key === active && 'bg-accent/60 font-medium')}
            >
              <span className="min-w-0 flex-1">{title}</span>
              {counts[key] ? <PanelCount {...counts[key]} /> : null}
            </a>
          </Popover.Close>
        </div>
      ))}
    </nav>
  )
}

// 列表页右上角的筛选
function PanelFilter({ options, value, counts, onChange }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label="筛选"
        className="assistant-filter ml-auto shrink-0 border-0 bg-transparent px-2 text-muted-foreground shadow-none dark:bg-transparent"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="end" className="z-(--z-popover)">
        {options.map(([key, label]) => (
          <SelectItem key={key} value={key}>
            {counts?.[key] > 0 ? `${label} ${counts[key]}` : label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

// 手机全屏面板与右侧抽屉的内边距：顶栏落在状态栏下面，内容避开左右刘海与底部 Home 指示条。
const SAFE_AREA_PADDING = 'pt-[var(--safe-top)] pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)]'

// 面板代码下载时的占位，版式与数据加载时相同
function PanelFallback({ panel, detail }) {
  const { title, shape } = panelLoading(panel, detail)
  const loading = <PanelLoading shape={shape} />
  return detail.length > 0 ? <DetailPage title={title}>{loading}</DetailPage> : loading
}

function PanelBody({ panel, ctx, onBack, onClose, narrow }) {
  const { title: panelTitle, filters, creatable, props } = panelOf(panel)
  const View = VIEWS[panel]
  const [title, setTitle] = useState('')
  const [filter, setFilter] = useState(filters?.[0][0])
  const [menuOpen, setMenuOpen] = useState(false)
  const guard = useRef(null)
  const back = () => {
    if (guard.current?.() !== false) onBack()
  }
  const filterCounts = panel === 'tasks' ? ctx.assistant.view?.board.done.counts : null

  return (
    <div className="assistant-panel flex h-full min-h-0 w-full">
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 max-md:h-auto max-md:min-h-13 max-md:py-1 max-md:px-2 items-center gap-1 border-b border-line pr-1 pl-1">
          {ctx.detail.length > 0 ? (
            <>
              <MobileBack label="返回" onClick={back} />
              <h2 className="m-0 line-clamp-2 min-w-0 flex-1 text-ui-body leading-5 font-semibold break-words text-foreground">{title}</h2>
            </>
          ) : (
            <>
              {narrow && <MobileBack label="返回对话" onClick={onClose} />}
              <Popover.Root open={menuOpen} onOpenChange={setMenuOpen}>
                <Popover.Trigger asChild>
                  <Button type="button" variant="ghost" aria-label="切换助理面板" className="assistant-panel-title min-w-0 shrink gap-2 px-2 font-semibold">
                    <span className="truncate">{panelTitle}</span>
                    <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </Button>
                </Popover.Trigger>
                <Popover.Portal>
                  <div className="fixed inset-0 z-(--z-overlay) bg-overlay" aria-hidden="true" onClick={() => setMenuOpen(false)} />
                </Popover.Portal>
                <Popover.Portal>
                  <Popover.Content
                    align="start"
                    alignOffset={narrow ? 0 : 8}
                    sideOffset={12}
                    collisionPadding={12}
                    aria-label="切换助理面板"
                    className="z-(--z-popover) max-h-[calc(var(--radix-popover-content-available-height)-12px)] w-56 overflow-y-auto rounded-xl border border-line bg-popover shadow-lift"
                  >
                    <PanelMenu active={panel} assistant={ctx.assistant} inbox={ctx.inbox} />
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
              {filters ? <PanelFilter options={filters} value={filter} counts={filterCounts} onChange={setFilter} /> : null}
              {creatable ? (
                <Button asChild variant="ghost" size="icon" className="nav-control shrink-0 text-muted-foreground">
                  <a href={assistantHref(panel, 'new')} aria-label="新建">
                    <Plus aria-hidden="true" />
                  </a>
                </Button>
              ) : null}
              {!narrow && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="关闭面板"
                  onClick={onClose}
                  className={cn('nav-control shrink-0 text-muted-foreground', !filters && 'ml-auto')}
                >
                  <CloseIcon />
                </Button>
              )}
            </>
          )}
        </header>
        <div className="relative min-h-0 flex-1 bg-canvas">
          <PanelContext.Provider value={{ setTitle, back, guard, leave: onBack }}>
            <LazyErrorBoundary key={panel}>
              <View fallback={<PanelFallback panel={panel} detail={ctx.detail} />} {...props({ ...ctx, filter })} />
            </LazyErrorBoundary>
          </PanelContext.Provider>
        </div>
      </section>
    </div>
  )
}

// 返回：详情是从助理页里点进来的就退回上一页，直接打开链接的回到上一级。
function useDetailBack(panel, detail, narrow) {
  const opened = useRef(new Set())
  useEffect(() => {
    const onHash = (event) => {
      const from = new URL(event.oldURL).hash
      const to = new URL(event.newURL).hash
      if (from.startsWith('#/assistant') && !from.startsWith(`${to}/`)) opened.current.add(to)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  // 宽屏的面板按上次看的打开时地址里没有面板名，补上后返回才能回到这一页
  useEffect(() => {
    if (!narrow && panel && ['', '#/', '#/assistant'].includes(location.hash)) history.replaceState(null, '', assistantHref(panel))
  }, [narrow, panel])
  return () => {
    if (opened.current.has(location.hash)) history.back()
    else location.replace(assistantParentHref(panel, detail))
  }
}

export default function AssistantWorkspace({ assistant, sending, onSendingChange, panel, detail, close, narrow }) {
  const drawer = useMediaQuery(ASSISTANT_DRAWER_QUERY)
  const panelOpen = Boolean(panel)
  const back = useDetailBack(panel, detail, narrow)

  // 面板打开期间按 30 秒节拍刷新收件箱第 1 页，供菜单角标与概览使用
  const inbox = useAssistantPanel('inbox', { normalize: normalizeInboxPanel, active: panelOpen })

  // 抽屉：按 Esc 关闭。面板菜单（Radix Popover）正开着时，Esc 只关菜单，不连带关抽屉。
  // 监听挂在捕获阶段：Radix 在 document 冒泡阶段处理 Esc 并卸载浮层，捕获阶段先于它判断页面里有没有 Radix 浮层。
  // 不看事件是否已被处理：App.jsx 的全局快捷键监听会对 Escape 调 preventDefault。
  useEffect(() => {
    if (!(drawer && panelOpen)) return undefined
    const onKey = (event) => {
      if (event.key !== 'Escape') return
      if (document.querySelector('[data-radix-popper-content-wrapper]')) return
      close()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [drawer, panelOpen, close])

  // 对话显示出来之后，把各面板提前下载好
  const ready = Boolean(assistant.view)
  useEffect(() => {
    if (ready) void loadAhead(PANELS.map((item) => item.load))
  }, [ready])

  const ctx = { assistant, detail, inbox }

  return (
    <div className="relative flex h-full min-h-0 min-w-0 w-full overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Assistant assistant={assistant} sending={sending} onSendingChange={onSendingChange} />
      </div>

      {drawer ? (
        panel ? (
          <div className="fixed inset-0 z-(--z-drawer)" data-assistant-drawer="true">
            <RowButton tabIndex={-1} aria-label="关闭面板" onClick={close} className="absolute inset-0 cursor-default bg-overlay hover:bg-overlay" />
            <aside
              className={`assistant-drawer absolute inset-y-0 right-0 flex w-(--assistant-w) max-w-full flex-col overflow-hidden border-l border-line bg-panel shadow-lift ${SAFE_AREA_PADDING}`}
            >
              <PanelBody key={panel} panel={panel} ctx={ctx} onBack={back} onClose={close} />
            </aside>
          </div>
        ) : null
      ) : narrow ? (
        panel ? (
          <Dialog.Root
            open
            onOpenChange={(open) => {
              if (!open) close()
            }}
          >
            <Dialog.Portal>
              <Dialog.Content
                className={`fixed inset-0 z-(--z-drawer) assistant-fullscreen flex flex-col overflow-hidden bg-panel outline-none ${SAFE_AREA_PADDING}`}
                aria-describedby={undefined}
                tabIndex={-1}
                onOpenAutoFocus={(event) => {
                  event.preventDefault()
                  event.currentTarget.focus()
                }}
              >
                <Dialog.Title className="sr-only">{panelOf(panel).title}</Dialog.Title>
                <PanelBody key={panel} panel={panel} ctx={ctx} onBack={back} onClose={close} narrow />
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        ) : null
      ) : panel ? (
        <aside className="flex w-(--assistant-w) shrink-0 flex-col overflow-hidden border-l border-line bg-panel">
          <PanelBody key={panel} panel={panel} ctx={ctx} onBack={back} onClose={close} />
        </aside>
      ) : null}
    </div>
  )
}
