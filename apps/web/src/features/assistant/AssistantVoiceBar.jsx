// 助理网页实时语音通话条组件，拨打的入口是输入框里的电话图标：
// - AssistantVoiceBar：助理对话页输入框上方，通话中显示状态、时长、字幕与工具动作，结束后短暂显示原因
// - VoiceTopbarBar：通话进行中切到控制台其他页面时，显示在顶栏的小通话条
import { Mic, MicOff, Phone, PhoneOff } from 'lucide-react'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import Empty from '../../components/Empty.jsx'
import { CollapseIcon } from '../../components/icons/Navigation.jsx'
import RowButton from '../../components/RowButton.jsx'
import { useNow } from '../../hooks/useTimers.js'
import { fmtTimer } from '../../lib/format.js'
import { getVoiceSnapshot, hangupVoiceCall, setVoiceExpanded, setVoiceMuted, subscribeVoice } from './voice.js'
import { isVoiceActive, VOICE_STATUS_TEXT, voiceSummaryText } from './voice-model.js'

const STATUS_DOT_CLASS = {
  connecting: 'bg-na-dot',
  listening: 'bg-ok-dot',
  speaking: 'bg-run-dot',
  thinking: 'bg-warn-dot',
  muted: 'bg-na-dot',
  ended: 'bg-na-dot',
}

/** 通话中的静音和挂断；顶栏里用小号。 */
function CallControls({ muted, compact }) {
  const shape = cn('shrink-0 rounded-full', compact ? 'size-6' : 'size-7')
  return (
    <>
      <Button
        type="button"
        variant={muted ? 'secondary' : compact ? 'ghost' : 'outline'}
        size="icon-sm"
        aria-label={muted ? '取消静音' : '静音'}
        aria-pressed={muted}
        data-voice-mute={muted ? 'muted' : 'live'}
        onClick={() => setVoiceMuted(!muted)}
        className={shape}
      >
        {muted ? <MicOff className="size-icon-sm" aria-hidden="true" /> : <Mic className="size-icon-sm" aria-hidden="true" />}
      </Button>
      <Button type="button" variant="destructive" size="icon-sm" aria-label="挂断" data-voice-hangup="true" onClick={() => hangupVoiceCall()} className={shape}>
        <PhoneOff className="size-icon-sm" aria-hidden="true" />
      </Button>
    </>
  )
}

export function VoiceTopbarBar({ visible = false }) {
  const st = useSyncExternalStore(subscribeVoice, getVoiceSnapshot)
  const active = isVoiceActive(st.status)
  const nowMs = useNow(1000, active && visible)

  if (!visible || !active) return null

  const durationText = fmtTimer(nowMs - st.startedAt)
  const dotClass = STATUS_DOT_CLASS[st.status] ?? 'bg-na-dot'

  return (
    <div
      data-voice-topbar="true"
      data-voice-status={st.status}
      className="flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-inset py-0.5 pr-1 pl-2 text-ui-caption shadow-xs"
    >
      <a
        href="#/assistant"
        className="inline-flex items-center gap-1.5 font-medium text-foreground no-underline hover:text-brand hover:no-underline"
        aria-label="返回助理对话页查看语音字幕"
        title="返回助理对话页查看语音字幕"
      >
        <i aria-hidden="true" className={cn('size-2 shrink-0 rounded-full max-[460px]:hidden', dotClass)} />
        <Phone aria-hidden="true" className="hidden size-4 text-ok max-[460px]:block" />
        <span className="whitespace-nowrap">{VOICE_STATUS_TEXT[st.status] ?? st.status}</span>
        <span className="text-muted-foreground tabular-nums">{durationText}</span>
      </a>
      <CallControls muted={st.muted} compact />
    </div>
  )
}

export default function AssistantVoiceBar({ onCollapse }) {
  const st = useSyncExternalStore(subscribeVoice, getVoiceSnapshot)
  const active = isVoiceActive(st.status)
  const nowMs = useNow(1000, active)
  const scrollRef = useRef(null)

  const lastLine = st.transcript.at(-1)
  const tailLen = lastLine ? lastLine.text.length : 0

  // biome-ignore lint/correctness/useExhaustiveDependencies: 字幕增长或展开时滚动到底部
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [st.expanded, st.transcript.length, tailLen])

  const collapse = (
    <Button type="button" variant="ghost" size="icon-sm" className="nav-control shrink-0 rounded-full" aria-label="收起通话条" onClick={onCollapse}>
      <CollapseIcon />
    </Button>
  )

  // 没说上话就结束的，只写原因；没有麦克风权限这类长句可以换行。
  if (st.status === 'ended' && st.transcript.length === 0)
    return (
      <div
        data-voice-dock="ended"
        className="flex min-h-10 shrink-0 items-center gap-2 rounded-xl border border-line bg-inset px-3 py-1.5 text-ui-caption shadow-lift"
      >
        <span data-voice-summary="true" className={cn('min-w-0 flex-1 font-medium', st.noticeKind === 'error' ? 'text-warn' : 'text-muted-foreground')}>
          {st.notice || '通话已结束'}
        </span>
        {collapse}
      </div>
    )

  const durationText = fmtTimer((st.endedAt || nowMs) - st.startedAt)
  const summary = voiceSummaryText(st)
  const dotClass = STATUS_DOT_CLASS[st.status] ?? 'bg-na-dot'

  return (
    <div
      data-voice-dock={st.status}
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-line bg-inset text-ui-caption shadow-lift',
        // 和决策卡挤在一起时先缩字幕，状态和按钮那一行始终在
        st.expanded ? 'min-h-40 shrink-[99]' : 'shrink-0',
      )}
    >
      <div className="flex min-h-10 shrink-0 items-center gap-1.5 px-3 py-1.5">
        <RowButton
          title={st.expanded ? '收起字幕' : '展开字幕'}
          aria-expanded={st.expanded}
          onClick={() => setVoiceExpanded(!st.expanded)}
          className="flex flex-1 items-center gap-2 rounded-md hover:bg-transparent"
        >
          <i aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', dotClass)} />
          <span data-voice-state={st.status} className="shrink-0 font-semibold whitespace-nowrap text-foreground">
            {VOICE_STATUS_TEXT[st.status] ?? st.status}
          </span>
          <span className="shrink-0 text-muted-foreground tabular-nums">{durationText}</span>
          <span
            data-voice-summary="true"
            className={cn('min-w-0 flex-1 truncate', st.notice && !active && st.noticeKind === 'error' ? 'font-medium text-warn' : 'text-muted-foreground')}
          >
            {summary}
          </span>
        </RowButton>

        {active ? <CallControls muted={st.muted} /> : null}
        {collapse}
      </div>

      {st.expanded ? (
        <div
          ref={scrollRef}
          data-voice-transcript="true"
          className="flex h-[min(280px,36dvh)] min-h-0 min-w-0 flex-col gap-1.5 overflow-y-auto overscroll-contain border-t border-row-line px-3 py-2 [&>:first-child]:mt-auto [&>.empty]:my-auto [&>.empty]:p-0"
        >
          {st.notice && active ? (
            <div
              data-voice-notice={st.noticeKind || 'info'}
              className={cn('text-ui-caption', st.noticeKind === 'error' ? 'text-warn' : 'text-muted-foreground')}
            >
              {st.notice}
            </div>
          ) : null}
          {st.transcript.length === 0 ? (
            <Empty>暂无通话记录</Empty>
          ) : (
            st.transcript.map((line) =>
              line.role === 'tool' ? (
                <div
                  key={line.id}
                  data-voice-line="tool"
                  className="max-w-[92%] self-center rounded-full bg-muted px-3 py-0.5 text-2xs break-words text-muted-foreground"
                >
                  {line.text}
                </div>
              ) : (
                <div
                  key={line.id}
                  data-voice-line={line.role}
                  className={cn(
                    'max-w-[85%] whitespace-pre-wrap break-words px-3 py-1.5 text-ui leading-relaxed',
                    line.role === 'in'
                      ? 'self-end rounded-xl rounded-br-sm bg-primary/15 text-foreground dark:bg-primary/25'
                      : 'self-start rounded-xl rounded-bl-sm bg-muted text-foreground',
                  )}
                >
                  {line.text}
                </div>
              ),
            )
          )}
        </div>
      ) : null}
    </div>
  )
}
