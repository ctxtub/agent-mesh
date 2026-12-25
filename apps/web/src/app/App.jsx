// 应用外壳：hash 路由解析 + 顶层共享状态（mesh / 主题三态 / 自动刷新）。
// 页面登记在 page-registry.js，默认入口是 #/assistant，助理面板是 #/assistant/<面板>[/<条目>]，
// 任务详情是 #/tasks/<编号>，#/skills?skill=&tab= 为技能页深链。
import { Keyboard, Menu } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { TooltipProvider } from '@/components/ui/tooltip'
import LazyErrorBoundary from '../components/LazyErrorBoundary.jsx'
import PageLoading from '../components/PageLoading.jsx'
import { VoiceTopbarBar } from '../features/assistant/AssistantVoiceBar.jsx'
import { ASSISTANT_FULLSCREEN_QUERY, assistantDetail, assistantPanelKey } from '../features/assistant/assistant-model.js'
import { useAssistant } from '../features/assistant/useAssistant.js'
import { useAssistantLayout } from '../features/assistant/useAssistantLayout.js'
import { onVoiceEnded, wakeVoiceAudio } from '../features/assistant/voice.js'
import { useAutoRefresh, useMeshList } from '../hooks/useMeshes.js'
import { useMediaQuery, useMobileLayout } from '../hooks/useMobileLayout.js'
import { useHeaderAction } from '../lib/header-action-bus.js'
import { lazyFrom, loadAhead } from '../lib/lazy-route.js'
import { usePageLoading } from '../lib/loading-bus.js'
import { applyTheme, savedTheme, saveTheme } from '../lib/theme.js'
import Header from './Header.jsx'
import Nav from './Nav.jsx'
import { FALLBACK_PAGE, PAGES, pageOf, SHORTCUT_HELP } from './page-registry.js'
import SignedOutBar from './SignedOutBar.jsx'
import { isEditing, parseShortcut } from './shortcuts.js'
import { useNavCounts } from './useNavCounts.js'

// 各页按需加载，各自一个 chunk；首屏只下载外壳和当前页
const VIEWS = Object.fromEntries(PAGES.map(({ key, load }) => [key, lazyFrom(load)]))
const AssistantWorkspace = VIEWS.assistant

// 按键文本渲染成键帽：「 / 」分隔的组合各成一组，组内空格分隔的键各一个 kbd；括注原样保留
function Keys({ text }) {
  const m = text.match(/^(.*?)(（.*）)?$/)
  const groups = m[1].trim().split(' / ')
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {groups.map((g, gi) => (
        <span key={g} className="inline-flex items-center gap-1">
          {gi > 0 ? <span className="px-0.5 text-subtle">/</span> : null}
          {g.split(' ').map((k, ki) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 键序固定
            <kbd key={ki}>{k}</kbd>
          ))}
        </span>
      ))}
      {m[2] ? <span className="ml-1 text-ui-caption text-muted-foreground">{m[2]}</span> : null}
    </span>
  )
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '')
  const [path] = raw.split('?')
  const parts = path.split('/')
  return { page: parts[0] || 'assistant', parts: parts.slice(1) }
}

// 脚本一执行就开始下载当前页的 chunk，与外壳渲染并行，不等到首次渲染才请求
const initialPage = pageOf(parseHash().page)
void initialPage.load().catch(() => {})

export default function App() {
  const loading = usePageLoading()
  const headerAction = useHeaderAction()
  const mobile = useMobileLayout()
  const [menuOpen, setMenuOpen] = useState(false)
  const viewRef = useRef(null)
  const [mesh, setMeshState] = useState(() => localStorage.getItem('console-mesh') || 'all')
  const [theme, setThemeState] = useState(savedTheme)
  const [route, setRoute] = useState(parseHash)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 路由切换时重置内容滚动位置。
  useEffect(() => {
    if (viewRef.current) viewRef.current.scrollTop = 0
  }, [route])
  useEffect(() => {
    const view = viewRef.current
    const measure = () => {
      const cs = getComputedStyle(view)
      view.style.setProperty('--view-height', `${view.clientHeight - Number.parseFloat(cs.paddingTop) - Number.parseFloat(cs.paddingBottom)}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(view)
    return () => observer.disconnect()
  }, [])
  const [tick, setTick] = useState(0)
  const [help, setHelp] = useState(false)
  const [assistantSending, setAssistantSending] = useState(false)
  useAutoRefresh(() => setTick((t) => t + 1))
  const meshList = useMeshList(tick)
  const counts = useNavCounts(route.page === 'assistant' ? 'all' : mesh, tick, meshList.list)
  const panelKey = assistantPanelKey(route)
  const layout = useAssistantLayout(panelKey, mobile)
  const panelFullscreen = useMediaQuery(ASSISTANT_FULLSCREEN_QUERY)
  const assistant = useAssistant({
    activePage: route.page === 'assistant',
    // 宽屏对话一直在页内；窄屏全屏显示面板时暂停对话快捷键
    onChatPage: route.page === 'assistant' && !(panelFullscreen && layout.panel),
    sending: assistantSending,
  })
  // 助理未启用时 #/assistant 回落到 Agent；未知路由同样回落，地址一并改过去
  const page = pageOf(assistant.checked && !assistant.available && route.page === 'assistant' ? FALLBACK_PAGE : route.page)
  const onAssistant = page.key === 'assistant'
  useEffect(() => {
    if (route.page !== page.key) location.replace(`#/${page.key}`)
  }, [route.page, page.key])
  const assistantNav = {
    available: assistant.available,
    pendingCount: assistant.counts.deciding,
  }
  const local = meshList.list.find((m) => m.local)

  // 首屏有内容之后，把其他页面提前下载好
  useEffect(() => {
    if (meshList.ready) void loadAhead(PAGES.map((item) => item.load))
  }, [meshList.ready])

  // 首次点击时预热共享 AudioContext，避免首次拨打时受自动播放策略阻塞。
  useEffect(() => {
    const onFirstClick = () => wakeVoiceAudio()
    window.addEventListener('click', onFirstClick, { once: true, capture: true })
    return () => window.removeEventListener('click', onFirstClick, { capture: true })
  }, [])

  // 语音通话结束后刷新一次助理视图，便于对话页及时呈现落盘的通话记录。
  useEffect(
    () =>
      onVoiceEnded((info) => {
        if (assistant.available && info?.hadReady) void assistant.refresh({ silent: true })
      }),
    [assistant.available, assistant.refresh],
  )

  // hash 路由：
  // 抽屉开关/切标签只改 hash 的 query——page+parts 未变时保持原 route 对象，
  // 不触发滚动归零 effect（[route] 依赖）与页面重渲染
  useEffect(() => {
    const onHash = () =>
      setRoute((r) => {
        const next = parseHash()
        return r.page === next.page && JSON.stringify(r.parts) === JSON.stringify(next.parts) ? r : next
      })
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    let prefixAt = 0
    const onKey = (e) => {
      const parsed = parseShortcut(
        {
          ...e,
          key: e.key,
          editing: isEditing(e.target) || Boolean(e.target?.closest?.('[role="combobox"]')),
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          isComposing: e.isComposing,
          repeat: e.repeat,
        },
        { prefixAt, page: route.page },
      )
      prefixAt = parsed.prefixAt
      const action = parsed.action
      if (!action) return
      e.preventDefault()
      if (action === 'help') {
        setHelp((v) => !v)
        return
      }
      if (action === 'escape') {
        setHelp(false)
        window.dispatchEvent(new CustomEvent('console-shortcut', { detail: action }))
        return
      }
      if (help) return
      if (action.startsWith('route:')) location.hash = `#/${action.slice(6)}`
      else window.dispatchEvent(new CustomEvent('console-shortcut', { detail: action }))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [route.page, help])

  useEffect(() => applyTheme(theme), [theme])

  // mesh 选择持久化 localStorage 'console-mesh'
  const setMesh = useCallback((v) => {
    localStorage.setItem('console-mesh', v)
    setMeshState(v)
  }, [])
  const setTheme = useCallback((pref) => {
    saveTheme(pref)
    setThemeState(pref)
  }, [])

  const renderPage = () => {
    if (onAssistant)
      return (
        <AssistantWorkspace
          fallback={<PageLoading />}
          assistant={assistant}
          sending={assistantSending}
          onSendingChange={setAssistantSending}
          detail={assistantDetail(route)}
          panel={layout.panel}
          close={layout.close}
          narrow={mobile}
        />
      )
    const View = VIEWS[page.key]
    const { key, ...props } = page.props({ mesh, counts, tick, route })
    return <View key={key} fallback={<PageLoading />} {...props} />
  }

  return (
    <TooltipProvider>
      <Dialog open={help} onOpenChange={setHelp}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="shortcut-dialog gap-5 rounded-2xl border-0 bg-card p-6 shadow-lift ring-1 ring-hairline-strong sm:max-w-[520px]"
        >
          <DialogHeader className="flex-row items-center justify-between gap-4">
            <DialogTitle className="flex items-center gap-2 text-ui-title font-semibold">
              <span className="grid size-8 place-items-center rounded-lg bg-muted text-muted-foreground" aria-hidden="true">
                <Keyboard className="size-4" />
              </span>
              键盘快捷键
            </DialogTitle>
            <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setHelp(false)}>
              关闭（Esc）
            </Button>
          </DialogHeader>
          <dl>
            {SHORTCUT_HELP.map(([keys, desc]) => (
              <div key={keys} className="contents">
                <dt>
                  <Keys text={keys} />
                </dt>
                <dd>{desc}</dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
      {!mobile && <Nav active={page.key} counts={counts} local={local} ready={meshList.ready} assistant={assistantNav} />}
      <div id="workspace">
        <header id="chrome">
          <Header
            onOpenPanel={onAssistant && !layout.panel ? layout.open : undefined}
            brain={onAssistant ? { label: assistant.view?.brainLabel, waiting: assistant.loading } : null}
            mobile={mobile}
            menu={
              mobile && (
                <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
                  <SheetTrigger asChild>
                    <Button type="button" variant="ghost" size="icon" className="nav-control" aria-label="打开导航">
                      <Menu className="size-icon-lg" strokeWidth={2} aria-hidden="true" />
                    </Button>
                  </SheetTrigger>
                  <SheetContent side="left" showCloseButton={false} className="mobile-nav" aria-describedby={undefined}>
                    <SheetTitle className="sr-only">Agent Mesh 导航</SheetTitle>
                    <Nav
                      active={page.key}
                      counts={counts}
                      local={local}
                      ready={meshList.ready}
                      assistant={assistantNav}
                      onNavigate={() => setMenuOpen(false)}
                    />
                    <SheetClose asChild>
                      <Button type="button" variant="outline">
                        关闭导航
                      </Button>
                    </SheetClose>
                  </SheetContent>
                </Sheet>
              )
            }
            mesh={mesh}
            onMeshChange={setMesh}
            theme={theme}
            onThemeChange={setTheme}
            meshList={meshList}
            quotaMeshes={counts.quotaMeshes}
            title={page.title}
            action={headerAction}
            voiceBar={<VoiceTopbarBar visible={!onAssistant} />}
          />
        </header>
        <SignedOutBar />
        <main id="view" data-assistant={onAssistant || undefined} ref={viewRef} className={page.fill ? 'view-fill' : undefined}>
          <div className="page-progress-slot">{loading && <div className="page-progress" role="progressbar" aria-label="正在加载" />}</div>
          <LazyErrorBoundary key={page.key}>{renderPage()}</LazyErrorBoundary>
        </main>
      </div>
    </TooltipProvider>
  )
}
