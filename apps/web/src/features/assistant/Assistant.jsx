// 助理「对话」页（#/assistant）：
// 会话组件与 Mesh 任务共用：右侧气泡、处理过程一行折叠、正文直接排在版心里；后台轮次是一行折叠卡。处理中逐步显示回复，可停止。
// 决策卡与通话条浮在底部，消息区按浮层高度留白，不盖住最后一条。
import { ArrowDown } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import Empty from '../../components/Empty.jsx'
import { CollapseIcon } from '../../components/icons/Navigation.jsx'
import Attachments from '../../components/session/Attachments.jsx'
import { Reply, rowGap, UserMessage, Working } from '../../components/session/Message.jsx'
import { holdPage } from '../../lib/page-busy.js'
import AssistantActionCard from './AssistantActionCard.jsx'
import AssistantComposer from './AssistantComposer.jsx'
import { PanelLoading } from './AssistantKit.jsx'
import AssistantProcess from './AssistantProcess.jsx'
import AssistantTaskStrip from './AssistantTaskStrip.jsx'
import AssistantTurnCard from './AssistantTurnCard.jsx'
import AssistantVoiceBar from './AssistantVoiceBar.jsx'
import { fetchAssistantView, sendAssistantTurn, stopAssistantTurn } from './assistant-api.js'
import { chatRows, foldTurns, stoppableTurn } from './assistant-chat-model.js'
import { mergeTurns, normalizeAssistantView } from './assistant-model.js'
import { previews, useAttachments } from './useAttachments.js'
import { getVoiceSnapshot, startVoiceCall, subscribeVoice } from './voice.js'
import { isVoiceActive, voiceEntry } from './voice-model.js'

const NEAR_BOTTOM = 64

function ChatRow({ row, onCancel }) {
  switch (row.kind) {
    case 'day':
      return (
        <div className="flex items-center gap-3 py-1 text-ui-caption text-subtle">
          <span aria-hidden="true" className="h-px flex-1 bg-line" />
          <span>{row.label}</span>
          <span aria-hidden="true" className="h-px flex-1 bg-line" />
        </div>
      )
    case 'user':
      return <UserMessage text={row.text} files={row.files} dim={row.note === '发送中'} meta={userMeta(row, onCancel)} />
    case 'card':
      return <AssistantTurnCard id={row.id} card={row.card} at={row.at} steps={row.steps} />
    case 'process':
      return <AssistantProcess id={row.id} steps={row.steps} live={row.live} />
    case 'files':
      return <Attachments files={row.files} />
    case 'reply':
      return <Reply text={row.text} live={row.live} />
    default:
      return <Working>{row.text}</Working>
  }
}

function userMeta(row, onCancel) {
  if (!row.time && !row.note) return null
  return (
    <>
      {row.channel ? <Badge variant="na">{row.channel}</Badge> : null}
      {row.note ? <span className="text-muted-foreground">{row.note}</span> : null}
      {row.queued ? (
        <Button
          type="button"
          variant="link"
          size="xs"
          onClick={() => onCancel(row.id)}
          className="assistant-cancel p-0 text-muted-foreground hover:text-foreground"
        >
          取消
        </Button>
      ) : null}
      {row.time ? <time>{row.time}</time> : null}
    </>
  )
}

export default function Assistant({ assistant, sending, onSendingChange }) {
  const { view, loading, error, counts, refresh } = assistant
  const [draft, setDraft] = useState('')
  const [sendError, setSendError] = useState('')
  const [pending, setPending] = useState([])
  const [stopping, setStopping] = useState('')
  const [dragging, setDragging] = useState(false)
  const attachments = useAttachments()
  const voice = useSyncExternalStore(subscribeVoice, getVoiceSnapshot)
  const voiceActive = isVoiceActive(voice.status)
  // 通话中可以收起通话条，输入框里的电话图标变绿，点它再展开。通话一结束就重新露出来，好看到原因。
  const [voiceHidden, setVoiceHidden] = useState(false)
  useEffect(() => {
    if (voice.status === 'ended') setVoiceHidden(false)
  }, [voice.status])
  const [history, setHistory] = useState(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [overlayHeight, setOverlayHeight] = useState(0)
  const scrollRef = useRef(null)
  const overlayRef = useRef(null)
  const stickBottomRef = useRef(true)
  // 往前翻页时记住翻页前离底部的距离，插入旧消息后视线位置不动
  const anchorRef = useRef(null)

  // 还有没发出去的附件，或正在发送：不自动刷新页面。没写完的文字由输入框自己判断。
  const unsent = sending || attachments.items.length > 0
  useEffect(() => (unsent ? holdPage(() => true) : undefined), [unsent])

  const conversation = view?.conversation
  useEffect(() => {
    if (!conversation) return
    setHistory((prev) => foldTurns(prev, conversation))
    const known = new Set([...conversation.turns, ...conversation.active].map((turn) => turn.id))
    setPending((prev) => (prev.some((turn) => known.has(turn.id)) ? prev.filter((turn) => !known.has(turn.id)) : prev))
  }, [conversation])

  const active = conversation?.active ?? []
  // 渲染时直接拼接最新视图，避免轮次刚写入历史的那一帧闪掉
  const { turns, nextBefore } = useMemo(() => foldTurns(history, conversation), [history, conversation])
  const rows = useMemo(
    () => chatRows({ turns, active: conversation?.active, pending, background: conversation?.background, busy: conversation?.busy, previews }),
    [turns, conversation, pending],
  )
  const stoppable = stoppableTurn(active)

  const actions = view?.actions ?? []
  const topAction = actions[0] ?? null
  const { collapsedActions, setCollapsedActions } = assistant
  // 按整组 id 判断，队尾新到的决策也会重新展开；相同数据轮询不打断收起状态。
  const showAction = topAction && actions.some((action) => !collapsedActions.has(action.id))
  const entry = voiceEntry(voice.status, { hidden: voiceHidden, available: view?.voiceAvailable === true })

  const openVoice = () => {
    setVoiceHidden(false)
    if (!voiceActive) void startVoiceCall()
  }

  const toBottom = useCallback((smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    stickBottomRef.current = true
    setAtBottom(true)
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reduce ? 'smooth' : 'auto' })
  }, [])

  // 内容或浮层高度变化后：翻旧消息时保持原位置，停在底部时继续贴底
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖渲染行与浮层高度触发
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (anchorRef.current !== null) {
      el.scrollTop = el.scrollHeight - anchorRef.current
      anchorRef.current = null
    } else if (stickBottomRef.current) el.scrollTop = el.scrollHeight
  }, [rows, overlayHeight])

  // biome-ignore lint/correctness/useExhaustiveDependencies: 首次加载完成后浮层才挂载
  useEffect(() => {
    const overlay = overlayRef.current
    const scroller = scrollRef.current
    if (!overlay || !scroller) return undefined
    // 键盘弹出、输入框变高时消息区变矮，停在底部的继续贴底
    const observer = new ResizeObserver(() => {
      setOverlayHeight(overlay.offsetHeight)
      if (stickBottomRef.current) scroller.scrollTop = scroller.scrollHeight
    })
    observer.observe(overlay)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [Boolean(view)])

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM
    stickBottomRef.current = near
    setAtBottom(near)
  }

  const loadOlder = async () => {
    if (!nextBefore || loadingOlder) return
    setLoadingOlder(true)
    setSendError('')
    try {
      const older = normalizeAssistantView(await fetchAssistantView({ before: nextBefore })).conversation
      const el = scrollRef.current
      anchorRef.current = el ? el.scrollHeight - el.scrollTop : null
      stickBottomRef.current = false
      setHistory((prev) => ({ turns: mergeTurns(older.turns, prev?.turns ?? []), nextBefore: older.nextBefore }))
    } catch (err) {
      setSendError(err?.message ?? '加载更早对话失败')
    } finally {
      setLoadingOlder(false)
    }
  }

  const submitTurn = async () => {
    const text = draft.trim()
    const files = attachments.take()
    const key = `local-${Date.now()}`
    onSendingChange(true)
    setSendError('')
    setDraft('')
    setPending((prev) => [
      ...prev,
      {
        key,
        input: text,
        at: Date.now(),
        files: files.map(({ id, name, size, image, preview }) => ({ id, name, size, kind: image ? 'image' : 'file', url: image ? preview : '' })),
      },
    ])
    toBottom()
    try {
      const { turnId } = await sendAssistantTurn(
        text,
        files.map((file) => file.id),
      )
      attachments.keep(files)
      setPending((prev) => prev.map((turn) => (turn.key === key ? { ...turn, id: turnId } : turn)))
      await refresh({ silent: true })
    } catch (err) {
      // 没送到：原话和附件放回输入区，已经写了新内容的接在后面
      setPending((prev) => prev.filter((turn) => turn.key !== key))
      setDraft((current) => [text, current].filter(Boolean).join('\n'))
      attachments.restore(files)
      setSendError(err?.message ?? '发送失败，请重试')
    } finally {
      onSendingChange(false)
    }
  }

  const stop = async (turnId) => {
    setStopping(turnId)
    setSendError('')
    try {
      await stopAssistantTurn(turnId)
      await refresh({ silent: true })
    } catch (err) {
      setSendError(err?.message ?? '停止失败，请重试')
    } finally {
      setStopping('')
    }
  }

  const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files')
  const onDrop = (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    setDragging(false)
    attachments.add(event.dataTransfer.files)
  }

  if (loading && !view)
    return (
      <div className="mx-auto w-full max-w-3xl">
        <PanelLoading shape="chat" />
      </div>
    )
  const notice = sendError || attachments.notice

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 整个对话区是拖放目标，键盘用户用「添加附件」按钮
    <div
      className="relative mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col"
      onDragOver={(event) => {
        if (!hasFiles(event)) return
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
      }}
      onDrop={onDrop}
    >
      {error ? <div className="notice error">{error}</div> : null}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          style={{ paddingBottom: overlayHeight ? overlayHeight + 24 : undefined }}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-4 [overflow-wrap:anywhere] [&>*]:min-w-0 [&_*]:max-w-full"
        >
          {nextBefore ? (
            <div className="flex justify-center pb-3">
              <Button type="button" variant="ghost" size="sm" disabled={loadingOlder} onClick={() => void loadOlder()} className="text-muted-foreground">
                {loadingOlder ? '加载中…' : '加载更早对话'}
              </Button>
            </div>
          ) : null}
          {view && !rows.length ? (
            <div className="my-auto">
              <Empty>暂无对话</Empty>
            </div>
          ) : null}
          {rows.map((row, idx) => (
            <div key={row.key} className={rowGap(row, idx)}>
              <ChatRow row={row} onCancel={(id) => void stop(id)} />
            </div>
          ))}
        </div>

        {!atBottom ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => toBottom(true)}
            style={{ bottom: overlayHeight ? overlayHeight + 16 : 12 }}
            className="session-enter absolute left-1/2 z-(--z-dropdown) -translate-x-1/2 gap-1.5 rounded-full bg-panel px-3 shadow-lift dark:bg-card"
          >
            <ArrowDown className="size-icon-sm" aria-hidden="true" />
            回到最新
          </Button>
        ) : null}

        <div
          ref={overlayRef}
          data-assistant-overlay=""
          className="absolute inset-x-3 bottom-2 z-(--z-dropdown) flex max-h-[min(50dvh,calc(100%-1rem))] flex-col gap-2"
        >
          {entry.bar && <AssistantVoiceBar onCollapse={() => setVoiceHidden(true)} />}
          {topAction && (
            <div hidden={!showAction} className={cn('min-h-0 flex-col rounded-xl bg-panel shadow-lift', showAction && 'flex')}>
              <AssistantActionCard
                floating
                action={topAction}
                total={actions.length}
                headerAction={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="收起"
                    className="nav-control -my-2 -mr-2"
                    onClick={() => setCollapsedActions(new Set(actions.map((action) => action.id)))}
                  >
                    <CollapseIcon />
                  </Button>
                }
                onAnswered={() => refresh({ silent: true })}
              />
            </div>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-col gap-2 px-3 pt-2 pb-3">
        <AssistantTaskStrip deciding={counts.deciding} running={counts.running} onOpen={() => setCollapsedActions(new Set())} />
        {notice ? (
          <div role="alert" className="px-1 text-ui-caption text-bad">
            {notice}
          </div>
        ) : null}
        <AssistantComposer
          draft={draft}
          onDraftChange={setDraft}
          attachments={attachments}
          sending={sending}
          stoppable={stoppable}
          stopping={Boolean(stopping)}
          onSubmit={() => void submitTurn()}
          onStop={() => void stop(stoppable.id)}
          voice={{ visible: entry.call, active: voiceActive, onOpen: openVoice }}
        />
      </div>

      {dragging ? (
        <div className="pointer-events-none absolute inset-2 z-(--z-popover) grid place-items-center rounded-2xl border-2 border-dashed border-brand bg-panel/85">
          <span className="text-ui-body font-medium text-foreground">松开以添加附件</span>
        </div>
      ) : null}
    </div>
  )
}
